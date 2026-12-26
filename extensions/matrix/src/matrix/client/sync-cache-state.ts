import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ISyncData, IRooms, IStoredClientOpts } from "matrix-js-sdk/lib/matrix.js";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { sha256Hex as digestText } from "openclaw/plugin-sdk/node-crypto-runtime";
import { asSafeIntegerInRange } from "openclaw/plugin-sdk/number-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isTruthyEnvValue } from "openclaw/plugin-sdk/runtime-env";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  chunkMatrixStateJson,
  pruneMatrixStateChunks,
  publishMatrixStateChunks,
  readMatrixStateChunks,
} from "../chunked-state.js";
import { LogService } from "../sdk/logger.js";
import { resolveMatrixSqliteStateEnv } from "../sqlite-state.js";

export const MATRIX_SYNC_CACHE_VERSION = 1;
const SYNC_CACHE_NAMESPACE = "sync-cache";
const SYNC_CACHE_MAX_ENTRIES = 20_000;
const SYNC_CACHE_MAX_CHUNKS = Math.floor((SYNC_CACHE_MAX_ENTRIES - 1) / 2);
const SYNC_CACHE_META_KEY = "current:meta";
const SYNC_CACHE_CHUNK_PREFIX = "current:sync:";
// JSON is escaped once more in the row; 256KB remains below the 1MiB value limit.
const SYNC_CACHE_CHUNK_BYTES = 256_000;

// Earlier releases could leave gigabytes of orphaned chunks. Deleting them is an
// operator decision, so the sweep is opt-in; the row cap bounds them otherwise.
const SYNC_CACHE_SWEEP_ENV = "OPENCLAW_MATRIX_SYNC_CACHE_SWEEP";
// Sweep a bounded slice per persist so shutdown never waits for the whole backlog.
const SYNC_CACHE_SWEEP_BATCHES = 32;
// Chunks precede their metadata, so a recent unknown chunk may belong to another
// process that is still publishing.
const SYNC_CACHE_SWEEP_MIN_AGE_MS = 5 * 60_000;

const syncCacheOperations = new KeyedAsyncQueue();

export type PersistedMatrixSyncStore = {
  version: number;
  savedSync: ISyncData | null;
  clientOptions?: IStoredClientOpts;
  cleanShutdown?: boolean;
  storeId?: string;
  identity?: MatrixSyncStoreIdentity;
  checkpoint?: MatrixShutdownCheckpoint;
};

export type MatrixSyncStoreIdentity = {
  accountId: string;
  homeserver: string;
  userId: string;
  deviceId: string | null;
};

export type MatrixShutdownCheckpoint = {
  requestId: string;
  suspensionId: string;
  predecessorProcessInstanceId: string;
  accountId: string;
  storeId: string;
  generation: string;
};

function normalizeCheckpoint(value: unknown): MatrixShutdownCheckpoint | undefined {
  if (!isRecord(value)) return undefined;
  const { requestId, suspensionId, predecessorProcessInstanceId, accountId, storeId, generation } =
    value;
  if (
    typeof requestId !== "string" ||
    !requestId.trim() ||
    typeof suspensionId !== "string" ||
    !suspensionId.trim() ||
    typeof predecessorProcessInstanceId !== "string" ||
    !predecessorProcessInstanceId.trim() ||
    typeof accountId !== "string" ||
    !accountId.trim() ||
    typeof storeId !== "string" ||
    !storeId.trim() ||
    typeof generation !== "string" ||
    !generation.trim()
  )
    return undefined;
  return { requestId, suspensionId, predecessorProcessInstanceId, accountId, storeId, generation };
}

function normalizeIdentity(value: unknown): MatrixSyncStoreIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const { accountId, homeserver, userId, deviceId } = value;
  if (
    typeof accountId !== "string" ||
    typeof homeserver !== "string" ||
    typeof userId !== "string" ||
    (typeof deviceId !== "string" && deviceId !== null)
  )
    return undefined;
  return { accountId, homeserver, userId, deviceId };
}

type MatrixSyncCacheMeta = {
  kind: "meta";
  version: number;
  generation: string;
  chunkCount: number;
  syncDigest?: string;
  clientOptions?: IStoredClientOpts;
  cleanShutdown?: boolean;
  storeId?: string;
  identity?: MatrixSyncStoreIdentity;
  checkpoint?: MatrixShutdownCheckpoint;
};

type MatrixSyncCacheChunk = {
  kind: "sync-chunk";
  index: number;
  data: string;
};

function uncleanSyncCacheMeta(meta: MatrixSyncCacheMeta): MatrixSyncCacheMeta {
  const unclean = { ...meta, cleanShutdown: false };
  delete unclean.checkpoint;
  return unclean;
}

export type MatrixSyncCacheRecord = MatrixSyncCacheMeta | MatrixSyncCacheChunk;

type MatrixSyncCacheAsyncStore = Pick<
  PluginStateKeyedStore<MatrixSyncCacheRecord>,
  "delete" | "entries" | "entriesInKeyRange" | "lookup" | "lookupMany" | "register"
>;

function normalizeRoomsData(value: unknown): IRooms | null {
  if (!isRecord(value)) {
    return null;
  }
  return {
    // SAFETY: Joined-room fields remain opaque SDK snapshot data after the record check.
    join: isRecord(value.join) ? (value.join as IRooms["join"]) : {},
    // SAFETY: Invited-room fields remain opaque SDK snapshot data after the record check.
    invite: isRecord(value.invite) ? (value.invite as IRooms["invite"]) : {},
    // SAFETY: Left-room fields remain opaque SDK snapshot data after the record check.
    leave: isRecord(value.leave) ? (value.leave as IRooms["leave"]) : {},
    // SAFETY: Knocked-room fields remain opaque SDK snapshot data after the record check.
    knock: isRecord(value.knock) ? (value.knock as IRooms["knock"]) : {},
  };
}

function toPersistedSyncData(value: unknown): ISyncData | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.nextBatch === "string" && value.nextBatch.trim()) {
    const roomsData = normalizeRoomsData(value.roomsData);
    if (!Array.isArray(value.accountData) || !roomsData) {
      return null;
    }
    return {
      nextBatch: value.nextBatch,
      accountData: value.accountData,
      roomsData,
    };
  }

  return null;
}

function normalizePersistedStore(value: unknown): PersistedMatrixSyncStore | null {
  if (!isRecord(value) || value.version !== MATRIX_SYNC_CACHE_VERSION) {
    return null;
  }
  return {
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync: toPersistedSyncData(value.savedSync),
    clientOptions: isRecord(value.clientOptions)
      ? (value.clientOptions as IStoredClientOpts) // SAFETY: SDK options remain opaque after record validation.
      : undefined,
    cleanShutdown: value.cleanShutdown === true,
    storeId: typeof value.storeId === "string" ? value.storeId : undefined,
    identity: normalizeIdentity(value.identity),
    checkpoint: normalizeCheckpoint(value.checkpoint),
  };
}

function normalizeLegacyPersistedStore(value: unknown): PersistedMatrixSyncStore | null {
  const persisted = normalizePersistedStore(value);
  if (persisted) {
    return persisted;
  }
  return {
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync: toPersistedSyncData(value),
    cleanShutdown: false,
  };
}

export async function readPersistedStoreFromStore(params: {
  storageRootDir: string;
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">;
}): Promise<PersistedMatrixSyncStore | null> {
  const { storageRootDir, store } = params;
  return syncCacheOperations.enqueue(path.resolve(storageRootDir), () => readPersistedStore(store));
}

/**
 * Consume clean shutdown evidence before a cursor advances past it, without
 * republishing an older snapshot. Read-only opens leave the evidence intact.
 */
export async function claimMatrixSyncCacheCleanShutdownInStore(params: {
  storageRootDir: string;
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "register">;
}): Promise<void> {
  return syncCacheOperations.enqueue(path.resolve(params.storageRootDir), async () => {
    const key = SYNC_CACHE_META_KEY;
    const meta = await params.store.lookup(key);
    if (isSyncCacheMeta(meta) && meta.cleanShutdown) {
      await params.store.register(key, uncleanSyncCacheMeta(meta));
    }
  });
}

async function readPersistedStore(
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">,
): Promise<PersistedMatrixSyncStore | null> {
  const meta = await store.lookup(SYNC_CACHE_META_KEY);
  if (!isSyncCacheMeta(meta)) {
    return null;
  }
  const chunks = await readMatrixStateChunks(
    store,
    Array.from({ length: meta.chunkCount }, (_, index) => chunkKey(meta.generation, index)),
    "sync-chunk",
  );
  const syncJson = chunks?.join("") ?? "";
  const intact =
    chunks !== null && (chunks.length === 0 || meta.syncDigest === digestText(syncJson));
  let savedSync: unknown = null;
  if (intact && chunks.length > 0) {
    try {
      savedSync = JSON.parse(syncJson);
    } catch {
      savedSync = null;
    }
  }
  return normalizePersistedStore({
    version: MATRIX_SYNC_CACHE_VERSION,
    savedSync,
    clientOptions: meta.clientOptions,
    cleanShutdown: intact && meta.cleanShutdown,
    storeId: meta.storeId,
    identity: meta.identity,
    checkpoint:
      intact && meta.checkpoint?.generation === meta.generation ? meta.checkpoint : undefined,
  });
}

function chunkKey(generation: string, index: number): string {
  return `${SYNC_CACHE_CHUNK_PREFIX}${generation}:${index}`;
}

function resolveLegacySyncCachePath(storageRootDir: string): string {
  return path.join(storageRootDir, "bot-storage.json");
}

function isSyncCacheMeta(value: unknown): value is MatrixSyncCacheMeta {
  return (
    isRecord(value) &&
    value.kind === "meta" &&
    value.version === MATRIX_SYNC_CACHE_VERSION &&
    typeof value.generation === "string" &&
    value.generation.trim() !== "" &&
    asSafeIntegerInRange(value.chunkCount, { min: 0, max: SYNC_CACHE_MAX_CHUNKS }) !== undefined
  );
}

function buildSyncCacheRows(payload: PersistedMatrixSyncStore): {
  meta: { key: string; value: MatrixSyncCacheMeta };
  chunks: { key: string; value: MatrixSyncCacheChunk }[];
} {
  const generation = payload.checkpoint?.generation ?? randomUUID().replaceAll("-", "");
  const syncJson = payload.savedSync ? JSON.stringify(payload.savedSync) : "";
  const chunkValues = chunkMatrixStateJson(
    syncJson,
    SYNC_CACHE_CHUNK_BYTES,
    SYNC_CACHE_MAX_CHUNKS,
    "Matrix sync cache exceeds SQLite chunk limit",
  );
  const chunks = chunkValues.map((data, index) => ({
    key: chunkKey(generation, index),
    value: {
      kind: "sync-chunk" as const,
      index,
      data,
    },
  }));
  return {
    chunks,
    meta: {
      key: SYNC_CACHE_META_KEY,
      value: {
        kind: "meta",
        version: MATRIX_SYNC_CACHE_VERSION,
        generation,
        chunkCount: chunks.length,
        ...(syncJson ? { syncDigest: digestText(syncJson) } : {}),
        ...(payload.clientOptions ? { clientOptions: payload.clientOptions } : {}),
        cleanShutdown: payload.cleanShutdown === true,
        ...(payload.storeId ? { storeId: payload.storeId } : {}),
        ...(payload.identity ? { identity: payload.identity } : {}),
        ...(payload.cleanShutdown && payload.checkpoint ? { checkpoint: payload.checkpoint } : {}),
      },
    },
  };
}
export async function readLegacyMatrixSyncCacheState(
  storageRootDir: string,
): Promise<PersistedMatrixSyncStore | null> {
  const { decodeUtf8Input, Utf8InputError } =
    await import("openclaw/plugin-sdk/runtime-doctor-migrations");
  try {
    const raw = decodeUtf8Input(
      await fs.readFile(resolveLegacySyncCachePath(storageRootDir)),
      "Legacy Matrix sync cache",
    );
    const persisted = normalizeLegacyPersistedStore(JSON.parse(raw));
    if (!persisted?.savedSync && !persisted?.clientOptions) {
      return null;
    }
    return persisted;
  } catch (error) {
    if (error instanceof Utf8InputError) {
      throw error;
    }
    return null;
  }
}

export async function hasMatrixSyncCacheStateInStore(params: {
  storageRootDir: string;
  store: Pick<PluginStateKeyedStore<MatrixSyncCacheRecord>, "lookup" | "lookupMany">;
}): Promise<boolean> {
  return Boolean((await readPersistedStoreFromStore(params))?.savedSync);
}

const syncCacheChunks = new Map<string, { keys: string[]; swept: boolean }>();

export async function writeMatrixSyncCacheStateToStore(params: {
  storageRootDir: string;
  payload: PersistedMatrixSyncStore;
  store: MatrixSyncCacheAsyncStore;
  beforeCleanPublish?: () => Promise<void>;
  shouldStopCleanup?: () => boolean;
}): Promise<void> {
  const { storageRootDir, store, payload } = params;
  const resolvedRoot = path.resolve(storageRootDir);
  const syncJson = payload.savedSync ? JSON.stringify(payload.savedSync) : "";
  const rows = buildSyncCacheRows(payload);
  return syncCacheOperations.enqueue(resolvedRoot, async () => {
    // A failed write forgets the previous generation, so only a sweep or the row
    // cap removes it.
    const previous = syncCacheChunks.get(resolvedRoot);
    syncCacheChunks.delete(resolvedRoot);
    let current: { keys: string[]; swept: boolean };
    let reused = false;
    const existing = await store.lookup(SYNC_CACHE_META_KEY);
    if (
      isSyncCacheMeta(existing) &&
      existing.syncDigest === rows.meta.value.syncDigest &&
      (!payload.checkpoint || existing.generation === payload.checkpoint.generation)
    ) {
      const existingKeys = Array.from({ length: existing.chunkCount }, (_, index) =>
        chunkKey(existing.generation, index),
      );
      const existingChunks = await readMatrixStateChunks(store, existingKeys, "sync-chunk");
      if (existingChunks?.join("") === syncJson) {
        reused = true;
        const reusedMeta: MatrixSyncCacheMetaRecord = {
          ...rows.meta.value,
          generation: existing.generation,
          chunkCount: existing.chunkCount,
        };
        current = { keys: existingKeys, swept: previous?.swept === true };
        syncCacheChunks.set(resolvedRoot, current);
        const metaChanged =
          (existing.cleanShutdown === true) !== (reusedMeta.cleanShutdown === true) ||
          !isDeepStrictEqual(existing.clientOptions, reusedMeta.clientOptions) ||
          existing.storeId !== reusedMeta.storeId ||
          !isDeepStrictEqual(existing.identity, reusedMeta.identity) ||
          !isDeepStrictEqual(existing.checkpoint, reusedMeta.checkpoint);
        if (payload.cleanShutdown) {
          if (metaChanged) {
            await params.beforeCleanPublish?.();
            const published = await store.lookup(SYNC_CACHE_META_KEY);
            if (!isSyncCacheMeta(published) || published.generation !== existing.generation) {
              throw new Error("Matrix checkpoint generation changed before clean publication");
            }
            await store.register(SYNC_CACHE_META_KEY, reusedMeta);
          }
          // Shutdown is time-limited, so cleanup never runs here.
          return;
        }
        if (metaChanged) {
          await store.register(SYNC_CACHE_META_KEY, uncleanSyncCacheMeta(reusedMeta));
        }
      }
    }
    if (!reused) {
      // Publish the snapshot unclean first. Its chunks and token-storage ownership
      // must both settle before this same generation can become shutdown evidence.
      await publishMatrixStateChunks(store, {
        ...rows,
        meta: { ...rows.meta, value: uncleanSyncCacheMeta(rows.meta.value) },
      });
      current = { keys: rows.chunks.map((row) => row.key), swept: false };
      syncCacheChunks.set(resolvedRoot, current);
      if (payload.cleanShutdown) {
        await params.beforeCleanPublish?.();
        const published = await store.lookup(rows.meta.key);
        if (!isSyncCacheMeta(published) || published.generation !== rows.meta.value.generation) {
          throw new Error("Matrix checkpoint generation changed before clean publication");
        }
        await store.register(rows.meta.key, rows.meta.value);
        // Shutdown is time-limited, so cleanup never runs here.
        return;
      }
    }
    // The snapshot is durable. Cleanup is retried by later persists and must
    // neither fail this one nor hold up a shutdown that starts meanwhile.
    try {
      const currentKeys = new Set(current!.keys);
      for (const key of previous?.keys ?? []) {
        if (params.shouldStopCleanup?.()) {
          return;
        }
        // A persist after a checkpoint reuses its generation, and so its keys.
        if (!currentKeys.has(key)) {
          await store.delete(key);
        }
      }
      if (!isTruthyEnvValue(process.env[SYNC_CACHE_SWEEP_ENV])) {
        return;
      }
      current!.swept =
        previous?.swept === true ||
        (await pruneMatrixStateChunks(store, current!.keys, SYNC_CACHE_CHUNK_PREFIX, {
          maxBatches: SYNC_CACHE_SWEEP_BATCHES,
          createdBefore: Date.now() - SYNC_CACHE_SWEEP_MIN_AGE_MS,
          shouldStop: params.shouldStopCleanup,
        }));
    } catch (error) {
      LogService.warn("MatrixSyncCacheStore", "Failed to clean up old Matrix sync chunks:", error);
    }
  });
}

export function openMatrixSyncCacheStoreOptions(storageRootDir: string) {
  return {
    namespace: SYNC_CACHE_NAMESPACE,
    maxEntries: SYNC_CACHE_MAX_ENTRIES,
    env: resolveMatrixSqliteStateEnv({ stateDir: storageRootDir }),
  };
}

export async function deleteMatrixSyncCacheStateFromStore(params: {
  storageRootDir: string;
  store: MatrixSyncCacheAsyncStore;
}): Promise<void> {
  const { storageRootDir, store } = params;
  const resolvedRoot = path.resolve(storageRootDir);
  return syncCacheOperations.enqueue(resolvedRoot, async () => {
    syncCacheChunks.delete(resolvedRoot);
    await store.delete(SYNC_CACHE_META_KEY);
    await pruneMatrixStateChunks(store, [], SYNC_CACHE_CHUNK_PREFIX);
    await fs.rm(resolveLegacySyncCachePath(storageRootDir), { force: true }).catch(() => undefined);
  });
}
