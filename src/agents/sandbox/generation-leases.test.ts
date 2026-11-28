import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";

const { stateDir, previous } = vi.hoisted(() => {
  const dir = require("node:fs").mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "generation-custody-"),
  );
  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = dir;
  return { stateDir: dir, previous: prev };
});
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { executeSandboxGenerationLeaseCommand as execute } from "./generation-leases.js";
import type { GenerationLeaseCommand } from "./generation-leases.kernel.js";

const scope = "docker:tenant:test";
const g1 = { id: "g1", engineIdentity: "engine-a", containerId: "container-1" };
const g2 = { id: "g2", engineIdentity: "engine-a", containerId: "container-2" };
const run = (command: GenerationLeaseCommand) => execute(command, () => {});
afterAll(async () => {
  await closeOpenClawStateDatabaseAsync();
  await fs.rm(stateDir, { recursive: true, force: true });
  if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previous;
});

describe("worker-backed sandbox generation custody", () => {
  it("serializes independent owners, fences stale revisions, and retains unknown work after reopen", async () => {
    await run({ op: "publishRevision", scope, expectedRevision: null, revision: "published-1" });
    await run({
      op: "activate",
      scope,
      revision: "published-1",
      expectedCurrent: null,
      generation: g1,
    });
    await Promise.all(
      ["a", "b"].map((id) =>
        run({
          op: "acquire",
          scope,
          revision: "published-1",
          generation: g1,
          lease: { id, owner: id },
        }),
      ),
    );
    await run({
      op: "publishRevision",
      scope,
      expectedRevision: "published-1",
      revision: "published-2",
    });
    await expect(
      run({
        op: "acquire",
        scope,
        revision: "published-1",
        generation: g1,
        lease: { id: "stale", owner: "stale" },
      }),
    ).rejects.toThrow("revision changed");
    await expect(
      run({
        op: "acquire",
        scope,
        revision: "published-2",
        generation: g1,
        lease: { id: "wrong", owner: "wrong" },
      }),
    ).rejects.toThrow("draining");
    await run({
      op: "activate",
      scope,
      revision: "published-2",
      expectedCurrent: "g1",
      generation: g2,
    });
    await closeOpenClawStateDatabaseAsync();
    const persisted = await run({ op: "inspect", scope });
    expect(persisted.generations.find((g) => g.id === "g1")?.leases).toHaveLength(2);
    await expect(
      run({
        op: "claimRetirement",
        scope,
        revision: "published-2",
        generation: g1,
        retirementToken: "retire-1",
      }),
    ).rejects.toThrow("in use");
    await expect(
      run({
        op: "release",
        scope,
        revision: "published-1",
        generation: g1,
        lease: { id: "a", owner: "wrong" },
      }),
    ).rejects.toThrow("ownership changed");
    for (const id of ["a", "b"])
      await run({
        op: "release",
        scope,
        revision: "published-1",
        generation: g1,
        lease: { id, owner: id },
      });
    await run({
      op: "claimRetirement",
      scope,
      revision: "published-2",
      generation: g1,
      retirementToken: "retire-1",
    });
    await expect(
      run({
        op: "acquire",
        scope,
        revision: "published-2",
        generation: g1,
        lease: { id: "late", owner: "late" },
      }),
    ).rejects.toThrow("draining");
    await run({
      op: "finishRetirement",
      scope,
      revision: "published-2",
      generation: g1,
      retirementToken: "retire-1",
      providerConfirmedAbsent: true,
    });
  });
  it("does not commit when owner admission is revoked", async () => {
    await expect(
      execute(
        { op: "publishRevision", scope, expectedRevision: "published-2", revision: "bad" },
        () => {
          throw new Error("revoked");
        },
      ),
    ).rejects.toThrow("revoked");
    expect((await run({ op: "inspect", scope })).revision).toBe("published-2");
  });

  it("atomically rejects two scopes claiming the same physical container", async () => {
    const scopes = ["docker:alias:a", "docker:alias:b"];
    await Promise.all(
      scopes.map((scope) =>
        run({ op: "publishRevision", scope, expectedRevision: null, revision: "r1" }),
      ),
    );
    const attempts = await Promise.allSettled(
      scopes.map((scope, index) =>
        run({
          op: "activate",
          scope,
          revision: "r1",
          expectedCurrent: null,
          generation: {
            id: `alias-${index}`,
            engineIdentity: "engine-alias",
            containerId: "same-container",
          },
        }),
      ),
    );
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    const states = await Promise.all(scopes.map((scope) => run({ op: "inspect", scope })));
    expect(states.flatMap((state) => state.generations)).toHaveLength(1);
  });

  it("retains retirement fencing across restart until the claimant confirms absence", async () => {
    const scope = "docker:retirement:fence";
    const generation = {
      id: "fenced",
      engineIdentity: "engine-fence",
      containerId: "container-fence",
    };
    await run({ op: "publishRevision", scope, expectedRevision: null, revision: "r1" });
    await run({ op: "activate", scope, revision: "r1", expectedCurrent: null, generation });
    await run({ op: "drain", scope, revision: "r1", generation });
    await run({
      op: "claimRetirement",
      scope,
      revision: "r1",
      generation,
      retirementToken: "owner-token",
    });
    await closeOpenClawStateDatabaseAsync();
    expect((await run({ op: "inspect", scope })).generations[0]?.phase).toBe("retiring");
    await expect(
      run({
        op: "finishRetirement",
        scope,
        revision: "r1",
        generation,
        retirementToken: "other-token",
        providerConfirmedAbsent: true,
      }),
    ).rejects.toThrow();
    await expect(
      run({
        op: "finishRetirement",
        scope,
        revision: "r1",
        generation,
        retirementToken: "owner-token",
        providerConfirmedAbsent: false as true,
      }),
    ).rejects.toThrow();
    await expect(
      run({
        op: "acquire",
        scope,
        revision: "r1",
        generation,
        lease: { id: "late", owner: "late" },
      }),
    ).rejects.toThrow();
    expect((await run({ op: "inspect", scope })).generations).toHaveLength(1);
    await run({
      op: "finishRetirement",
      scope,
      revision: "r1",
      generation,
      retirementToken: "owner-token",
      providerConfirmedAbsent: true,
    });
    expect((await run({ op: "inspect", scope })).generations).toHaveLength(0);
  });

  it("fails closed when persisted custody is malformed, without overwriting it", async () => {
    const scope = "docker:corrupt";
    await run({ op: "publishRevision", scope, expectedRevision: null, revision: "r1" });
    await closeOpenClawStateDatabaseAsync();
    const db = new DatabaseSync(resolveOpenClawStateSqlitePath());
    const key = createHash("sha256").update(scope).digest("hex");
    db.prepare(
      "UPDATE sandbox_registry_entries SET entry_json = ? WHERE registry_kind = ? AND container_name = ?",
    ).run("{broken", "sandbox-generation-custody-v1", key);
    db.close();
    await expect(run({ op: "inspect", scope })).rejects.toThrow(
      "Invalid sandbox generation custody",
    );
    await expect(
      run({ op: "publishRevision", scope, expectedRevision: null, revision: "replacement" }),
    ).rejects.toThrow("Invalid sandbox generation custody");
    await closeOpenClawStateDatabaseAsync();
    const readback = new DatabaseSync(resolveOpenClawStateSqlitePath(), { readOnly: true });
    expect(
      readback
        .prepare(
          "SELECT entry_json FROM sandbox_registry_entries WHERE registry_kind = ? AND container_name = ?",
        )
        .get("sandbox-generation-custody-v1", key)?.entry_json,
    ).toBe("{broken");
    readback.close();
  });

  it.each(["missing", "mismatched"])(
    "fails closed when the physical container claim is %s",
    async (damage) => {
      const scope = `docker:physical-${damage}`;
      const generation = {
        id: `physical-${damage}`,
        engineIdentity: "engine-physical-corruption",
        containerId: `container-${damage}`,
      };
      await run({ op: "publishRevision", scope, expectedRevision: null, revision: "r1" });
      await run({ op: "activate", scope, revision: "r1", expectedCurrent: null, generation });
      await closeOpenClawStateDatabaseAsync();
      const key = createHash("sha256")
        .update(JSON.stringify([generation.engineIdentity, generation.containerId]))
        .digest("hex");
      const db = new DatabaseSync(resolveOpenClawStateSqlitePath());
      if (damage === "missing") {
        db.prepare("DELETE FROM sandbox_registry_entries WHERE registry_kind = ? AND container_name = ?")
          .run("sandbox-generation-physical-claim-v1", key);
      } else {
        db.prepare("UPDATE sandbox_registry_entries SET entry_json = ? WHERE registry_kind = ? AND container_name = ?")
          .run("{}", "sandbox-generation-physical-claim-v1", key);
      }
      db.close();
      await expect(run({ op: "inspect", scope })).rejects.toThrow("physical claim is missing or mismatched");
      await expect(run({ op: "acquire", scope, revision: "r1", generation, lease: { id: "new", owner: "new" } })).rejects.toThrow("physical claim is missing or mismatched");
    },
  );
});
