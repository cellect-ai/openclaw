import fs from "node:fs/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
const { dir, previous } = vi.hoisted(() => {
  const dir = require("node:fs").mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "generation-normalized-"),
  );
  const previous = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = dir;
  return { dir, previous };
});
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { executeSandboxGenerationLeaseCommand as run } from "./generation-leases.js";
import type { GenerationLeaseCommand } from "./generation-leases.kernel.js";
const send = (command: GenerationLeaseCommand) => run(command, () => {});
const scope = "engine:tenant-a";
const g = { id: "generation-1", engineIdentity: "engine-1", containerId: "container-1" };
afterAll(async () => {
  await closeOpenClawStateDatabaseAsync();
  await fs.rm(dir, { recursive: true, force: true });
  if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previous;
});
describe("normalized sandbox custody", () => {
  it("persists owner leases, excludes cross-scope aliases and retains non-reusable tombstones", async () => {
    await send({ op: "publishRevision", scope, expectedRevision: null, revision: "r1" });
    const first = await send({
      op: "activate",
      scope,
      expectedCurrent: null,
      revision: "r1",
      generation: g,
    });
    const identity = { ...g, epoch: first.current! };
    await Promise.all(
      ["a", "b"].map((id) =>
        send({
          op: "acquire",
          scope,
          revision: "r1",
          generation: identity,
          lease: { id, owner: id },
        }),
      ),
    );
    await send({ op: "publishRevision", scope: "other", expectedRevision: null, revision: "r1" });
    await expect(
      send({
        op: "activate",
        scope: "other",
        expectedCurrent: null,
        revision: "r1",
        generation: { ...g, id: "alias" },
      }),
    ).rejects.toThrow("identity already exists");
    await send({ op: "drain", scope, revision: "r1", generation: identity });
    await closeOpenClawStateDatabaseAsync();
    expect((await send({ op: "inspect", scope })).generations[0].leases).toHaveLength(2);
    await expect(
      send({
        op: "claimRetirement",
        scope,
        revision: "r1",
        generation: identity,
        retirementToken: "token",
      }),
    ).rejects.toThrow("in use");
    for (const id of ["a", "b"])
      await send({
        op: "release",
        scope,
        revision: "r1",
        generation: identity,
        lease: { id, owner: id },
      });
    await send({
      op: "claimRetirement",
      scope,
      revision: "r1",
      generation: identity,
      retirementToken: "token",
    });
    await expect(
      send({
        op: "finishRetirement",
        scope,
        revision: "r1",
        generation: identity,
        retirementToken: "wrong",
        providerConfirmedAbsent: true,
      }),
    ).rejects.toThrow("not claimed");
    await send({
      op: "finishRetirement",
      scope,
      revision: "r1",
      generation: identity,
      retirementToken: "token",
      providerConfirmedAbsent: true,
    });
    await expect(
      send({
        op: "activate",
        scope: "other",
        expectedCurrent: null,
        revision: "r1",
        generation: { ...g, id: "alias" },
      }),
    ).rejects.toThrow("identity already exists");
    const next = await send({
      op: "activate",
      scope,
      expectedCurrent: null,
      revision: "r1",
      generation: { ...g, id: "generation-2", containerId: "container-2" },
    });
    expect(next.current).toBeGreaterThan(identity.epoch);
    await expect(
      send({
        op: "acquire",
        scope,
        revision: "r1",
        generation: next.generations[0],
        lease: { id: "a", owner: "a" },
      }),
    ).rejects.toThrow("identity already used");
    await expect(
      send({
        op: "release",
        scope,
        revision: "r1",
        generation: identity,
        lease: { id: "a", owner: "a" },
      }),
    ).rejects.toThrow("identity changed");
  });
});
