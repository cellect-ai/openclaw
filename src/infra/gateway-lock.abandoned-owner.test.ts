import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { mockLinuxNamespace } from "./gateway-lock-namespace.test-support.js";
import {
  classifyGatewayLockProcessNamespace,
  GATEWAY_OWNER_HEARTBEAT_ABANDONED_MS,
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
} from "./gateway-lock-payload.js";
import { acquireGatewayLock, resolveGatewayLockPaths } from "./gateway-lock.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function setup() {
  const dir = tempDirs.make("openclaw-gateway-lock-abandoned-");
  const configPath = path.join(dir, "openclaw.json");
  await fs.writeFile(configPath, "{}", "utf8");
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: dir,
    OPENCLAW_CONFIG_PATH: configPath,
  };
  const lockDir = path.join(dir, "__locks");
  const namespace = mockLinuxNamespace(dir);
  const { stateLockPath } = resolveGatewayLockPaths(env, lockDir);
  fsSync.mkdirSync(lockDir, { recursive: true });
  return { env, lockDir, namespace, stateLockPath, configPath };
}

// A `docker run --volumes-from` helper: same kernel boot, own hostname and PID namespace.
function otherContainer(namespace: Awaited<ReturnType<typeof setup>>["namespace"]) {
  return {
    ...namespace,
    host: `${namespace.host}-helper`,
    pidNsInode: "4026539999",
  };
}

function age(file: string, ms: number) {
  const when = new Date(Date.now() - ms);
  fsSync.utimesSync(file, when, when);
}

describe("abandoned cross-namespace gateway owner", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a recently renewed holder in another container", async () => {
    const { namespace, stateLockPath } = await setup();
    await fs.writeFile(stateLockPath, "{}");
    age(stateLockPath, GATEWAY_OWNER_HEARTBEAT_STALE_MS + 1_000);
    expect(
      classifyGatewayLockProcessNamespace(
        { pid: 7, processNamespace: otherContainer(namespace) },
        stateLockPath,
      ),
    ).toBe("unknown");
  });

  it("reclassifies a holder silent far beyond its self-retirement deadline", async () => {
    const { namespace, stateLockPath } = await setup();
    await fs.writeFile(stateLockPath, "{}");
    age(stateLockPath, GATEWAY_OWNER_HEARTBEAT_ABANDONED_MS + 1_000);
    expect(
      classifyGatewayLockProcessNamespace(
        { pid: 7, processNamespace: otherContainer(namespace) },
        stateLockPath,
      ),
    ).toBe("dead");
  });

  it("never reclassifies without a lock path or from another boot and host", async () => {
    const { namespace, stateLockPath } = await setup();
    await fs.writeFile(stateLockPath, "{}");
    age(stateLockPath, GATEWAY_OWNER_HEARTBEAT_ABANDONED_MS + 1_000);
    const other = otherContainer(namespace);
    expect(classifyGatewayLockProcessNamespace({ pid: 7, processNamespace: other })).toBe(
      "unknown",
    );
    const otherBoot = {
      ...other,
      identity: namespace.identity.replace(/[0-9a-f]/i, (d) => (d === "1" ? "2" : "1")),
    };
    expect(
      classifyGatewayLockProcessNamespace({ pid: 7, processNamespace: otherBoot }, stateLockPath),
    ).toBe("unknown");
    expect(
      classifyGatewayLockProcessNamespace({ pid: 7, processNamespace: null }, stateLockPath),
    ).toBe("unknown");
  });

  it("starts over a state lock whose helper container died silently", async () => {
    const { env, lockDir, namespace, stateLockPath, configPath } = await setup();
    const payload = {
      pid: 7,
      createdAt: new Date().toISOString(),
      configPath,
      role: "sqlite-maintenance",
      processNamespace: otherContainer(namespace),
    };
    await fs.writeFile(stateLockPath, JSON.stringify(payload));
    age(stateLockPath, GATEWAY_OWNER_HEARTBEAT_ABANDONED_MS + 1_000);
    const lock = await acquireGatewayLock({
      env,
      allowInTests: true,
      timeoutMs: 0,
      lockDir,
    });
    expect(lock).not.toBeNull();
    await lock?.release();
  });

  it("refuses a state lock from another container that renewed recently", async () => {
    const { env, lockDir, namespace, stateLockPath, configPath } = await setup();
    const payload = {
      pid: 7,
      createdAt: new Date().toISOString(),
      configPath,
      role: "sqlite-maintenance",
      processNamespace: otherContainer(namespace),
    };
    await fs.writeFile(stateLockPath, JSON.stringify(payload));
    await expect(
      acquireGatewayLock({ env, allowInTests: true, timeoutMs: 0, lockDir }),
    ).rejects.toThrow("cannot verify Gateway ownership");
  });
});
