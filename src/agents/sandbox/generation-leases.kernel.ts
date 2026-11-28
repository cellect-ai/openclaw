import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";

// These records provide lifecycle custody, not execution authorization. The caller
// must validate the publication token against its authoritative owner.
export type GenerationIdentity = { id: string; engineIdentity: string; containerId: string };
type Lease = { id: string; owner: string };
type Generation = GenerationIdentity & {
  revision: string;
  phase: "current" | "draining" | "retiring";
  retirementToken?: string;
  leases: Lease[];
};
type Scope = {
  version: 1;
  scope: string;
  revision: string;
  current: string | null;
  generations: Generation[];
};
export type GenerationLeaseCommand =
  | { op: "inspect"; scope: string }
  | { op: "publishRevision"; scope: string; expectedRevision: string | null; revision: string }
  | {
      op: "activate";
      scope: string;
      revision: string;
      expectedCurrent: string | null;
      generation: GenerationIdentity;
    }
  | {
      op: "acquire" | "release";
      scope: string;
      revision: string;
      generation: GenerationIdentity;
      lease: Lease;
    }
  | {
      op: "drain";
      scope: string;
      revision: string;
      generation: GenerationIdentity;
    }
  | {
      op: "claimRetirement";
      scope: string;
      revision: string;
      generation: GenerationIdentity;
      retirementToken: string;
    }
  | {
      op: "finishRetirement";
      scope: string;
      revision: string;
      generation: GenerationIdentity;
      retirementToken: string;
      providerConfirmedAbsent: true;
    };
export type GenerationLeaseResult = {
  revision: string | null;
  current: string | null;
  generations: Generation[];
};
const KIND = "sandbox-generation-custody-v1";
const PHYSICAL_KIND = "sandbox-generation-physical-claim-v1";
const MAX_GENERATIONS = 32;
const MAX_LEASES = 256;
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024;
}
function assertIdentity(value: GenerationIdentity) {
  if (!value || !text(value.id) || !text(value.engineIdentity) || !text(value.containerId))
    throw new Error("Invalid sandbox generation identity");
}
function validateScope(value: unknown, scope: string): value is Scope {
  if (!value || typeof value !== "object") return false;
  const state = value as Scope;
  if (
    state.version !== 1 ||
    state.scope !== scope ||
    !text(state.revision) ||
    !(state.current === null || text(state.current)) ||
    !Array.isArray(state.generations) ||
    state.generations.length > MAX_GENERATIONS
  )
    return false;
  const ids = new Set<string>();
  const containers = new Set<string>();
  let currentCount = 0;
  for (const generation of state.generations) {
    if (
      !generation ||
      !text(generation.id) ||
      !text(generation.engineIdentity) ||
      !text(generation.containerId) ||
      !text(generation.revision) ||
      ids.has(generation.id) ||
      !["current", "draining", "retiring"].includes(generation.phase) ||
      !Array.isArray(generation.leases) ||
      generation.leases.length > MAX_LEASES
    )
      return false;
    const physicalKey = JSON.stringify([generation.engineIdentity, generation.containerId]);
    if (containers.has(physicalKey)) return false;
    ids.add(generation.id);
    containers.add(physicalKey);
    if (generation.phase === "current") {
      if (generation.id !== state.current) return false;
      currentCount++;
    }
    if (
      generation.phase === "retiring"
        ? !text(generation.retirementToken) || generation.leases.length !== 0
        : generation.retirementToken !== undefined
    )
      return false;
    const leaseIds = new Set<string>();
    for (const lease of generation.leases) {
      if (!lease || !text(lease.id) || !text(lease.owner) || leaseIds.has(lease.id)) return false;
      leaseIds.add(lease.id);
    }
  }
  return state.current === null ? currentCount === 0 : currentCount === 1;
}
function rowKey(scope: string): string {
  return createHash("sha256").update(scope).digest("hex");
}
function physicalKey(generation: GenerationIdentity): string {
  return rowKey(JSON.stringify([generation.engineIdentity, generation.containerId]));
}
function physicalClaim(db: DatabaseSync, generation: GenerationIdentity): string | null {
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "sandbox_registry_entries">>(db)
      .selectFrom("sandbox_registry_entries")
      .select("entry_json")
      .where("registry_kind", "=", PHYSICAL_KIND)
      .where("container_name", "=", physicalKey(generation)),
  ).rows[0];
  return row?.entry_json ?? null;
}
function claimPayload(scope: string, generation: GenerationIdentity): string {
  return JSON.stringify({
    version: 1,
    scope,
    id: generation.id,
    engineIdentity: generation.engineIdentity,
    containerId: generation.containerId,
  });
}
function insertPhysicalClaim(
  db: DatabaseSync,
  scope: string,
  generation: GenerationIdentity,
): void {
  const claim = {
    registry_kind: PHYSICAL_KIND,
    container_name: physicalKey(generation),
    entry_json: claimPayload(scope, generation),
    updated_at: Date.now(),
    backend_id: null,
    cdp_port: null,
    config_hash: null,
    config_label_kind: null,
    created_at_ms: null,
    image: null,
    last_used_at_ms: null,
    no_vnc_port: null,
    runtime_label: null,
    session_key: null,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "sandbox_registry_entries">>(db)
      .insertInto("sandbox_registry_entries")
      .values(claim),
  );
}
function removePhysicalClaim(db: DatabaseSync, generation: GenerationIdentity): void {
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "sandbox_registry_entries">>(db)
      .deleteFrom("sandbox_registry_entries")
      .where("registry_kind", "=", PHYSICAL_KIND)
      .where("container_name", "=", physicalKey(generation)),
  );
}
function read(db: DatabaseSync, scope: string): Scope | null {
  const row = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "sandbox_registry_entries">>(db)
      .selectFrom("sandbox_registry_entries")
      .select("entry_json")
      .where("registry_kind", "=", KIND)
      .where("container_name", "=", rowKey(scope)),
  ).rows[0];
  if (!row) return null;
  let state: unknown;
  try {
    state = JSON.parse(String(row.entry_json));
  } catch {
    throw new Error("Invalid sandbox generation custody");
  }
  if (!validateScope(state, scope)) throw new Error("Invalid sandbox generation custody");
  for (const generation of state.generations) {
    if (physicalClaim(db, generation) !== claimPayload(scope, generation))
      throw new Error("Sandbox physical claim is missing or mismatched");
  }
  return state;
}
function write(db: DatabaseSync, state: Scope): void {
  const row = {
    registry_kind: KIND,
    container_name: rowKey(state.scope),
    entry_json: JSON.stringify(state),
    updated_at: Date.now(),
    backend_id: null,
    cdp_port: null,
    config_hash: null,
    config_label_kind: null,
    created_at_ms: null,
    image: null,
    last_used_at_ms: null,
    no_vnc_port: null,
    runtime_label: null,
    session_key: null,
  };
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "sandbox_registry_entries">>(db)
      .insertInto("sandbox_registry_entries")
      .values(row)
      .onConflict((conflict) =>
        conflict
          .columns(["registry_kind", "container_name"])
          .doUpdateSet({ entry_json: row.entry_json, updated_at: row.updated_at }),
      ),
  );
}
/** Called only inside the canonical state worker's immediate write transaction. */
export function applyGenerationLeaseCommand(
  db: DatabaseSync,
  command: GenerationLeaseCommand,
): GenerationLeaseResult {
  if (!text(command.scope)) throw new Error("Invalid sandbox scope");
  let state = read(db, command.scope);
  if (command.op === "inspect") return state ?? { revision: null, current: null, generations: [] };
  if (command.op === "publishRevision") {
    if (!text(command.revision) || (state?.revision ?? null) !== command.expectedRevision)
      throw new Error("Sandbox publication revision changed");
    if (!state)
      state = {
        version: 1,
        scope: command.scope,
        revision: command.revision,
        current: null,
        generations: [],
      };
    else state.revision = command.revision;
    write(db, state);
    return state;
  }
  if (!state || (command.op !== "release" && state.revision !== command.revision))
    throw new Error("Sandbox publication revision changed");
  assertIdentity(command.generation);
  if (command.op === "activate") {
    if (state.current !== command.expectedCurrent)
      throw new Error("Sandbox current generation changed");
    const existing = state.generations.find((g) => g.id === command.generation.id);
    if (existing) {
      if (
        existing.containerId === command.generation.containerId &&
        existing.engineIdentity === command.generation.engineIdentity &&
        existing.phase === "current"
      )
        return state;
      throw new Error("Sandbox generation identity already exists");
    }
    if (physicalClaim(db, command.generation) !== null) {
      throw new Error("Sandbox physical container identity already exists");
    }
    if (state.generations.length >= MAX_GENERATIONS)
      throw new Error("Sandbox generation custody is full");
    insertPhysicalClaim(db, command.scope, command.generation);
    const previous = state.generations.find((g) => g.id === state.current);
    if (previous) previous.phase = "draining";
    state.generations.push({
      ...command.generation,
      revision: state.revision,
      phase: "current",
      leases: [],
    });
    state.current = command.generation.id;
  } else {
    const generation = state.generations.find((g) => g.id === command.generation.id);
    if (
      !generation ||
      generation.containerId !== command.generation.containerId ||
      generation.engineIdentity !== command.generation.engineIdentity
    )
      throw new Error("Sandbox generation identity changed");
    if (command.op === "acquire" || command.op === "release") {
      if (!command.lease || !text(command.lease.id) || !text(command.lease.owner))
        throw new Error("Invalid sandbox lease identity");
      const index = generation.leases.findIndex((item) => item.id === command.lease.id);
      if (command.op === "acquire") {
        if (
          generation.phase !== "current" ||
          state.current !== generation.id ||
          generation.revision !== state.revision
        )
          throw new Error("Sandbox generation is draining");
        if (index >= 0) {
          if (generation.leases[index].owner !== command.lease.owner)
            throw new Error("Sandbox lease ownership changed");
          return state;
        }
        if (generation.leases.length >= MAX_LEASES)
          throw new Error("Sandbox lease custody is full");
        generation.leases.push({ ...command.lease });
      } else {
        if (index < 0 || generation.leases[index].owner !== command.lease.owner)
          throw new Error("Sandbox lease ownership changed");
        generation.leases.splice(index, 1);
      }
    } else if (command.op === "drain") {
      if (generation.phase === "current") {
        generation.phase = "draining";
        state.current = null;
      }
    } else if (command.op === "claimRetirement") {
      if (!text(command.retirementToken)) throw new Error("Invalid sandbox retirement token");
      if (generation.phase === "retiring" && generation.retirementToken === command.retirementToken)
        return state;
      if (generation.phase !== "draining" || generation.leases.length)
        throw new Error("Sandbox generation is in use");
      generation.phase = "retiring";
      generation.retirementToken = command.retirementToken;
    } else {
      if (
        generation.phase !== "retiring" ||
        !text(command.retirementToken) ||
        generation.retirementToken !== command.retirementToken
      )
        throw new Error("Sandbox generation retirement was not claimed");
      if (command.providerConfirmedAbsent !== true)
        throw new Error("Sandbox provider absence is unconfirmed");
      removePhysicalClaim(db, generation);
      state.generations = state.generations.filter((item) => item !== generation);
    }
  }
  write(db, state);
  return state;
}
