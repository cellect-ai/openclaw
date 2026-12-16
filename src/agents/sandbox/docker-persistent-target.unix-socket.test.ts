import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containerState } from "./container-inspect.js";
import {
  assertDockerPersistentTargetCurrent,
  bindDockerPersistentTarget,
  readDockerPersistentContainer,
} from "./docker-persistent-target.js";

const servers: Array<{ server: http.Server; dir: string }> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const entry = servers.pop()!;
    await new Promise<void>((resolve) => {
      entry.server.close(() => resolve());
    });
    fs.rmSync(entry.dir, { recursive: true, force: true });
  }
});

async function startUnixDockerStub(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-docker-sock-"));
  const socketPath = path.join(dir, "docker.sock");
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  servers.push({ server, dir });
  return { endpoint: `unix://${socketPath}` };
}

describe("Docker Unix-socket fast path", () => {
  it("verifies daemon identity and detects daemon replacement over Unix socket without spawning docker CLI", async () => {
    let daemonId = "daemon-alpha-1234";
    const paths: string[] = [];
    const { endpoint } = await startUnixDockerStub((req, res) => {
      paths.push(req.url ?? "");
      if (req.url === "/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ID: daemonId }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const target = { kind: "docker" as const, endpoint, daemonId: "daemon-alpha-1234" };
    const engine = await assertDockerPersistentTargetCurrent(target);
    expect(engine.globalArgs).toEqual(["--host", endpoint]);
    expect(paths).toEqual(["/info"]);

    daemonId = "daemon-beta-5678";
    await expect(assertDockerPersistentTargetCurrent(target)).rejects.toThrow(
      "Original Docker daemon changed",
    );
    expect(paths).toEqual(["/info", "/info"]);
  });

  it("inspects persistent container and containerState directly over Unix socket", async () => {
    const containerId = "a".repeat(64);
    const startedAt = "2026-12-04T20:00:00.000Z";
    const { endpoint } = await startUnixDockerStub((req, res) => {
      if (
        req.url === `/containers/${containerId}/json` ||
        req.url === "/containers/sbx-warm/json"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            Id: containerId,
            State: { Running: true, Paused: false, Pid: 42, StartedAt: startedAt },
            Config: { Labels: { "openclaw.configHash": "hash-xyz" } },
            HostConfig: { ReadonlyRootfs: true, Tmpfs: { "/tmp": "rw,noexec" } },
            Mounts: [{ Type: "bind", Source: "/host/work", Destination: "/workspace", RW: true }],
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "No such container" }));
    });

    const engine = bindDockerPersistentTarget({
      kind: "docker",
      endpoint,
      daemonId: "daemon-alpha-1234",
    });

    await expect(readDockerPersistentContainer(engine, containerId)).resolves.toEqual({
      kind: "running",
      startedAt,
    });
    await expect(readDockerPersistentContainer(engine, "b".repeat(64))).resolves.toEqual({
      kind: "extinct",
    });

    const state = await containerState(engine, "sbx-warm", { includePaused: true });
    expect(state).toMatchObject({
      exists: true,
      running: true,
      paused: false,
      id: containerId,
      readOnlyRoot: true,
      configHash: "hash-xyz",
    });
    await expect(containerState(engine, "sbx-missing", { strict: true })).resolves.toEqual({
      exists: false,
      running: false,
    });
  });
});
