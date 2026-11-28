import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";

type GenerationBase = { id: string; engineIdentity: string; containerId: string };
export type GenerationIdentity = GenerationBase & { epoch: number };
type Lease = { id: string; owner: string };
type Generation = GenerationIdentity & {
  revision: string;
  phase: "current" | "draining" | "retiring" | "retired";
  retirementToken?: string;
  leases: Lease[];
};
export type GenerationLeaseCommand =
  | { op: "inspect"; scope: string }
  | { op: "publishRevision"; scope: string; expectedRevision: string | null; revision: string }
  | {
      op: "activate";
      scope: string;
      revision: string;
      expectedCurrent: number | null;
      generation: GenerationBase;
    }
  | {
      op: "acquire" | "release";
      scope: string;
      revision: string;
      generation: GenerationIdentity;
      lease: Lease;
    }
  | { op: "drain"; scope: string; revision: string; generation: GenerationIdentity }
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
  current: number | null;
  generations: Generation[];
};
type Tables = Pick<
  DB,
  "sandbox_generation_scopes" | "sandbox_generations" | "sandbox_generation_leases"
>;
const MAX_GENERATIONS = 32;
const MAX_LEASES = 256;
const text = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 1024;
function requireGeneration(g: GenerationBase) {
  if (!g || !text(g.id) || !text(g.engineIdentity) || !text(g.containerId))
    throw new Error("Invalid sandbox generation identity");
}
/** Invoked in the canonical worker's admitted immediate SQLite transaction. */
export function applyGenerationLeaseCommand(
  db: DatabaseSync,
  command: GenerationLeaseCommand,
): GenerationLeaseResult {
  if (!text(command.scope)) throw new Error("Invalid sandbox scope");
  const k = getNodeSqliteKysely<Tables>(db);
  const query = <T>(q: Parameters<typeof executeSqliteQuerySync>[1]) =>
    executeSqliteQuerySync(db, q).rows as T[];
  const scopeRow = () =>
    query<{ revision: string; current_epoch: number | null }>(
      k
        .selectFrom("sandbox_generation_scopes")
        .select(["revision", "current_epoch"])
        .where("scope", "=", command.scope),
    )[0];
  const result = (): GenerationLeaseResult => {
    const scope = scopeRow();
    if (!scope) return { revision: null, current: null, generations: [] };
    const rows = query<{
      epoch: number;
      generation_id: string;
      engine_identity: string;
      container_id: string;
      revision: string;
      phase: Generation["phase"];
      retirement_token: string | null;
    }>(
      k
        .selectFrom("sandbox_generations")
        .selectAll()
        .where("scope", "=", command.scope)
        .where("phase", "!=", "retired")
        .orderBy("epoch"),
    );
    const generations = rows.map((row) => ({
      epoch: row.epoch,
      id: row.generation_id,
      engineIdentity: row.engine_identity,
      containerId: row.container_id,
      revision: row.revision,
      phase: row.phase,
      ...(row.retirement_token ? { retirementToken: row.retirement_token } : {}),
      leases: query<{ id: string; owner: string }>(
        k
          .selectFrom("sandbox_generation_leases")
          .select(["lease_id as id", "owner_id as owner"])
          .where("generation_epoch", "=", row.epoch)
          .where("state", "=", "active"),
      ),
    }));
    const currents = generations.filter((g) => g.phase === "current");
    if (
      currents.length > 1 ||
      (scope.current_epoch === null
        ? currents.length !== 0
        : currents.length !== 1 || currents[0]?.epoch !== scope.current_epoch)
    )
      throw new Error("Invalid sandbox generation custody");
    return { revision: scope.revision, current: scope.current_epoch, generations };
  };
  let state = result();
  if (command.op === "inspect") return state;
  if (command.op === "publishRevision") {
    if (!text(command.revision) || state.revision !== command.expectedRevision)
      throw new Error("Sandbox publication revision changed");
    if (state.revision === null)
      executeSqliteQuerySync(
        db,
        k
          .insertInto("sandbox_generation_scopes")
          .values({ scope: command.scope, revision: command.revision, current_epoch: null }),
      );
    else
      executeSqliteQuerySync(
        db,
        k
          .updateTable("sandbox_generation_scopes")
          .set({ revision: command.revision })
          .where("scope", "=", command.scope),
      );
    return result();
  }
  if (state.revision === null || (command.op !== "release" && state.revision !== command.revision))
    throw new Error("Sandbox publication revision changed");
  requireGeneration(command.generation);
  if (command.op === "activate") {
    if (state.current !== command.expectedCurrent)
      throw new Error("Sandbox current generation changed");
    if (state.generations.length >= MAX_GENERATIONS)
      throw new Error("Sandbox generation custody is full");
    // UNIQUE constraints retain every prior physical and logical identity as a tombstone.
    const conflict = query<{ epoch: number }>(
      k
        .selectFrom("sandbox_generations")
        .select("epoch")
        .where((eb) =>
          eb.or([
            eb.and([
              eb("scope", "=", command.scope),
              eb("generation_id", "=", command.generation.id),
            ]),
            eb.and([
              eb("engine_identity", "=", command.generation.engineIdentity),
              eb("container_id", "=", command.generation.containerId),
            ]),
          ]),
        )
        .limit(1),
    )[0];
    if (conflict) throw new Error("Sandbox physical or generation identity already exists");
    if (state.current !== null)
      executeSqliteQuerySync(
        db,
        k
          .updateTable("sandbox_generations")
          .set({ phase: "draining" })
          .where("epoch", "=", state.current),
      );
    const inserted = query<{ epoch: number }>(
      k
        .insertInto("sandbox_generations")
        .values({
          scope: command.scope,
          generation_id: command.generation.id,
          engine_identity: command.generation.engineIdentity,
          container_id: command.generation.containerId,
          revision: state.revision,
          phase: "current",
          retirement_token: null,
        })
        .returning("epoch"),
    )[0];
    if (!inserted) throw new Error("Sandbox generation allocation failed");
    executeSqliteQuerySync(
      db,
      k
        .updateTable("sandbox_generation_scopes")
        .set({ current_epoch: inserted.epoch })
        .where("scope", "=", command.scope),
    );
    return result();
  }
  if (!Number.isSafeInteger(command.generation.epoch) || command.generation.epoch <= 0)
    throw new Error("Invalid sandbox generation epoch");
  const generation = state.generations.find(
    (g) =>
      g.epoch === command.generation.epoch &&
      g.id === command.generation.id &&
      g.engineIdentity === command.generation.engineIdentity &&
      g.containerId === command.generation.containerId,
  );
  if (!generation) throw new Error("Sandbox generation identity changed");
  if (command.op === "acquire" || command.op === "release") {
    if (!command.lease || !text(command.lease.id) || !text(command.lease.owner))
      throw new Error("Invalid sandbox lease identity");
    if (command.op === "acquire") {
      if (
        generation.phase !== "current" ||
        state.current !== generation.epoch ||
        generation.revision !== state.revision
      )
        throw new Error("Sandbox generation is draining");
      const prior = query<{ generation_epoch: number; owner_id: string; state: string }>(
        k
          .selectFrom("sandbox_generation_leases")
          .select(["generation_epoch", "owner_id", "state"])
          .where("lease_id", "=", command.lease.id),
      )[0];
      if (prior) {
        if (
          prior.generation_epoch === generation.epoch &&
          prior.owner_id === command.lease.owner &&
          prior.state === "active"
        )
          return state;
        throw new Error("Sandbox lease identity already used");
      }
      if (generation.leases.length >= MAX_LEASES) throw new Error("Sandbox lease custody is full");
      executeSqliteQuerySync(
        db,
        k.insertInto("sandbox_generation_leases").values({
          lease_id: command.lease.id,
          generation_epoch: generation.epoch,
          owner_id: command.lease.owner,
          state: "active",
        }),
      );
    } else {
      const prior = generation.leases.find(
        (l) => l.id === command.lease.id && l.owner === command.lease.owner,
      );
      if (!prior) throw new Error("Sandbox lease ownership changed");
      executeSqliteQuerySync(
        db,
        k
          .updateTable("sandbox_generation_leases")
          .set({ state: "settled" })
          .where("lease_id", "=", command.lease.id),
      );
    }
  } else if (command.op === "drain") {
    if (generation.phase === "current") {
      executeSqliteQuerySync(
        db,
        k
          .updateTable("sandbox_generations")
          .set({ phase: "draining" })
          .where("epoch", "=", generation.epoch),
      );
      executeSqliteQuerySync(
        db,
        k
          .updateTable("sandbox_generation_scopes")
          .set({ current_epoch: null })
          .where("scope", "=", command.scope),
      );
    }
  } else if (command.op === "claimRetirement") {
    if (!text(command.retirementToken)) throw new Error("Invalid sandbox retirement token");
    if (generation.phase === "retiring" && generation.retirementToken === command.retirementToken)
      return state;
    if (generation.phase !== "draining" || generation.leases.length)
      throw new Error("Sandbox generation is in use");
    executeSqliteQuerySync(
      db,
      k
        .updateTable("sandbox_generations")
        .set({ phase: "retiring", retirement_token: command.retirementToken })
        .where("epoch", "=", generation.epoch),
    );
  } else if (command.op === "finishRetirement") {
    if (
      generation.phase !== "retiring" ||
      !text(command.retirementToken) ||
      generation.retirementToken !== command.retirementToken
    )
      throw new Error("Sandbox generation retirement was not claimed");
    if (command.providerConfirmedAbsent !== true)
      throw new Error("Sandbox provider absence is unconfirmed");
    executeSqliteQuerySync(
      db,
      k
        .updateTable("sandbox_generations")
        .set({ phase: "retired" })
        .where("epoch", "=", generation.epoch),
    );
  }
  state = result();
  return state;
}
