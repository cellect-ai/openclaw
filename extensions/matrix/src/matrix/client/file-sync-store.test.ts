import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ClientEvent, createClient, type ISyncResponse } from "matrix-js-sdk/lib/matrix.js";
import { RustCrypto } from "matrix-js-sdk/lib/rust-crypto/rust-crypto.js";
import { SyncState } from "matrix-js-sdk/lib/sync.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  resetPluginStateStoreForTests,
  createPluginStateKeyedStoreForTests,
  openOpenClawStateDatabase,
  createPluginStateSyncKeyedStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMatrixRuntime } from "../../runtime.js";
import { MatrixClient } from "../sdk.js";
import { SqliteBackedMatrixSyncStore } from "./file-sync-store.js";
import * as matrixStorage from "./storage.js";
import {
  hasMatrixSyncCacheStateInStore,
  readPersistedStoreFromStore,
  openMatrixSyncCacheStoreOptions,
  type MatrixSyncCacheRecord,
} from "./sync-cache-state.js";
import { matrixSyncResponse, useSyncStoreFixture } from "./sync-store.test-support.js";
function createSyncResponse(nextBatch: string): ISyncResponse {
  const event = {
    content: { body: "hello", msgtype: "m.text" },
    event_id: "$message",
    origin_server_ts: 1,
    sender: "@user:example.org",
    type: "m.room.message",
  };
  return matrixSyncResponse(nextBatch, "!room:example.org", event, "t0", [
    { content: { theme: "dark" }, type: "com.openclaw.test" },
  ]);
}
describe("SqliteBackedMatrixSyncStore", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const storage = useSyncStoreFixture("openclaw-matrix-sync-store-");
  const openStore = () => SqliteBackedMatrixSyncStore.create(storage.root);
  const cacheOptions = () => openMatrixSyncCacheStoreOptions(storage.root);
  const syncCache = () =>
    createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>("matrix", cacheOptions());
  const asyncCache = () =>
    createPluginStateKeyedStoreForTests<MatrixSyncCacheRecord>("matrix", cacheOptions());
  const invalidCache = { savedSync: null, cleanShutdown: false };
  async function seededStore(token: string, clean = false) {
    const store = await openStore();
    await store.setSyncData(createSyncResponse(token));
    if (clean) {
      store.markCleanShutdown();
    }
    await store.flush();
    return store;
  }
  it("keeps a cache generation intact while another store instance publishes", async () => {
    const runtime = getMatrixRuntime();
    const openKeyedStore = runtime.state.openKeyedStoreV2.bind(runtime.state);
    const metadataRead = createDeferred<void>();
    const releaseRead = createDeferred<void>();
    const writeStarted = vi.fn();
    let pauseReads = false;
    vi.spyOn(runtime.state, "openKeyedStoreV2").mockImplementation((options) => {
      const store = openKeyedStore(options);
      if (options.namespace !== "sync-cache") {
        return store;
      }
      return {
        ...store,
        lookup: async (key) => {
          const value = await store.lookup(key);
          if (pauseReads && key === "current:meta") {
            metadataRead.resolve();
            await releaseRead.promise;
          }
          return value;
        },
        register: async (...args) => {
          writeStarted();
          return store.register(...args);
        },
      };
    });
    const writer = await seededStore("previous-generation", true);
    writeStarted.mockClear();
    pauseReads = true;
    const reading = SqliteBackedMatrixSyncStore.create(`${storage.root}/.`);
    await metadataRead.promise;
    await writer.setSyncData(createSyncResponse("next-generation"));
    const writing = writer.flush();
    try {
      await setImmediate();
      const interleaved = writeStarted.mock.calls.length > 0;
      if (interleaved) {
        await writing;
      }
      releaseRead.resolve();
      const restored = await reading;
      await writing;
      expect(restored.getSyncToken()).toBe("previous-generation");
      expect(restored.hasSavedSyncFromCleanShutdown()).toBe(true);
      expect(interleaved).toBe(false);
      const latest = await openStore();
      expect(latest.getSyncToken()).toBe("next-generation");
      expect(latest.hasSavedSyncFromCleanShutdown()).toBe(false);
    } finally {
      releaseRead.resolve();
      await Promise.allSettled([reading, writing]);
    }
  });
  it("joins deletion before freezing or persisting newer sync data", async () => {
    const runtime = getMatrixRuntime();
    const openKeyedStore = runtime.state.openKeyedStoreV2.bind(runtime.state);
    const deleting = createDeferred<void>();
    const release = createDeferred<void>();
    vi.spyOn(runtime.state, "openKeyedStoreV2").mockImplementation((options) => {
      const store = openKeyedStore(options);
      return {
        ...store,
        delete: async (key) => {
          if (key === "current:meta") {
            deleting.resolve();
            await release.promise;
          }
          return store.delete(key);
        },
      };
    });
    const store = await seededStore("old");
    const deletion = store.deleteAllData();
    await deleting.promise;
    await store.setSyncData(createSyncResponse("new"));
    const flush = store.flush();
    let frozen = false;
    const freeze = store.freezeSyncCursorPersistence().then(() => {
      frozen = true;
    });
    await Promise.resolve();
    expect(frozen).toBe(false);
    release.resolve();
    await Promise.all([deletion, flush, freeze]);
    const restored = await openStore();
    expect(restored.getSyncToken()).toBe("new");
  });
  it("restores multi-chunk sync data and rejects a bad digest with lookup-only stores", async () => {
    const response = createSyncResponse("large-cursor");
    response.account_data.events.push({
      type: "com.openclaw.large",
      // Sized for 256 KB sync-cache chunks so chunk 10 is still a middle chunk.
      content: { value: "🦞".repeat(800_000) },
    });
    const writer = await openStore();
    await writer.setSyncData(structuredClone(response));
    await writer.flush();
    const room = response.rooms.join?.["!room:example.org"];
    assert(room);
    room["org.matrix.msc4222.state_after"] = { events: [] };
    const expected = {
      nextBatch: "large-cursor",
      accountData: response.account_data.events,
      roomsData: response.rooms,
    };
    const restored = await openStore();
    await expect(restored.getSavedSync()).resolves.toEqual(expected);
    const sync = syncCache();
    const asyncStore = asyncCache();
    const asyncReader = { lookup: (key: string) => asyncStore.lookup(key) };
    const readParams = { storageRootDir: storage.root, store: asyncReader };
    expect((await readPersistedStoreFromStore(readParams))?.savedSync).toEqual(expected);
    await expect(hasMatrixSyncCacheStateInStore(readParams)).resolves.toBe(true);
    const chunk = sync
      .entries()
      .find((row) => row.value.kind === "sync-chunk" && row.value.index === 10);
    if (!chunk || chunk.value.kind !== "sync-chunk") {
      throw new Error("expected sync chunk 10");
    }
    sync.register(chunk.key, { ...chunk.value, data: "modified" });
    expect(await readPersistedStoreFromStore(readParams)).toMatchObject(invalidCache);
    await expect(hasMatrixSyncCacheStateInStore(readParams)).resolves.toBe(false);
  });
  it("validates selected chunk JSON after earlier gaps with bulk stores", async () => {
    const options = cacheOptions();
    const { db } = openOpenClawStateDatabase({ env: options.env });
    const insert = db.prepare(
      "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES ('matrix', 'sync-cache', ?, ?, 1, NULL)",
    );
    insert.run(
      "current:meta",
      JSON.stringify({ kind: "meta", version: 1, generation: "corrupt", chunkCount: 2 }),
    );
    insert.run("current:sync:corrupt:1", "invalid JSON");
    const sync = syncCache();
    const readParams = { storageRootDir: storage.root, store: asyncCache() };
    const firstKey = "current:sync:corrupt:0";
    for (const early of ["invalid", "missing"]) {
      if (early === "invalid") {
        sync.register(firstKey, { kind: "sync-chunk", index: -1, data: "" });
      } else {
        sync.delete(firstKey);
      }
      expect(await readPersistedStoreFromStore(readParams)).toMatchObject(invalidCache);
      await expect(hasMatrixSyncCacheStateInStore(readParams)).resolves.toBe(false);
    }
    sync.register(firstKey, { kind: "sync-chunk", index: 0, data: "" });
    await expect(readPersistedStoreFromStore(readParams)).rejects.toMatchObject({
      code: "PLUGIN_STATE_CORRUPT",
    });
    await expect(hasMatrixSyncCacheStateInStore(readParams)).rejects.toMatchObject({
      code: "PLUGIN_STATE_CORRUPT",
    });
  });
  it("ignores metadata with impossible chunk counts", async () => {
    syncCache().register("current:meta", {
      kind: "meta",
      version: 1,
      generation: "corrupt",
      chunkCount: 20_000,
      cleanShutdown: true,
    });
    const syncStore = await openStore();
    expect(syncStore.hasSavedSync()).toBe(false);
    await expect(syncStore.getSavedSyncToken()).resolves.toBe(null);
  });
  it("fails persistence instead of silently dropping sync data when sqlite is unavailable", async () => {
    vi.spyOn(getMatrixRuntime().state, "openKeyedStoreV2").mockImplementation(() => {
      throw new Error("sqlite unavailable");
    });
    const syncStore = await openStore();
    await syncStore.setSyncData(createSyncResponse("unavailable-token"));
    await expect(syncStore.flush()).rejects.toThrow(/sqlite store is unavailable/i);
  });
  it.each([false, true])("freezes the admitted cursor with discard=%s", async (discard) => {
    const store = await openStore();
    await store.setSyncData(createSyncResponse("before-freeze"));
    await store.freezeSyncCursorPersistence();
    if (discard) {
      store.discardPendingSyncCursorPersistence();
    } else {
      await store.setSyncData(createSyncResponse("after-freeze"));
      store.markCleanShutdown();
    }
    await store.flush();
    const persisted = await openStore();
    expect(persisted.hasSavedSync()).toBe(!discard);
    await expect(persisted.getSavedSyncToken()).resolves.toBe(discard ? null : "before-freeze");
    expect(persisted.hasSavedSyncFromCleanShutdown()).toBe(!discard);
  });
  it("coalesces background persistence until the debounce window elapses", async () => {
    vi.useFakeTimers();
    const store = await openStore();
    await store.setSyncData(createSyncResponse("s111"));
    await store.setSyncData(createSyncResponse("s222"));
    await store.storeClientOptions({ lazyLoadMembers: true });
    expect((await openStore()).hasSavedSync()).toBe(false);
    await vi.advanceTimersByTimeAsync(59_999);
    expect((await openStore()).hasSavedSync()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    await store.flush();
    const persisted = await openStore();
    expect(persisted.hasSavedSync()).toBe(true);
    await expect(persisted.getSavedSyncToken()).resolves.toBe("s222");
    await expect(persisted.getClientOptions()).resolves.toEqual({ lazyLoadMembers: true });
  });

  it("rejects corrupt cursor chunks even when metadata carries clean operation proof", async () => {
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    await store.setSyncData(createSyncResponse("private-cursor"));
    await store.freezeSyncCursorPersistence();
    store.markCleanShutdown(operation);
    await store.flush();
    const state = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      openMatrixSyncCacheStoreOptions(storage.root),
    );
    const chunk = state.entries().find((row) => row.value.kind === "sync-chunk");
    if (!chunk || chunk.value.kind !== "sync-chunk") throw new Error("Missing chunk fixture");
    state.register(chunk.key, { ...chunk.value, data: "corrupt cursor snapshot" });
    const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(successor.hasSavedSync()).toBe(false);
    expect(successor.getCheckpointStatus().restored).toBeNull();
  });

  it("publishes no clean evidence when token-storage ownership settlement fails", async () => {
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    await store.setSyncData(createSyncResponse("private-cursor"));
    await store.freezeSyncCursorPersistence();
    store.markCleanShutdown(operation);
    vi.spyOn(matrixStorage, "claimCurrentTokenStorageState").mockRejectedValue(
      new Error("claim failed"),
    );
    await expect(store.flush()).rejects.toThrow("claim failed");
    const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(successor.hasSavedSync()).toBe(true);
    expect(successor.hasSavedSyncFromCleanShutdown()).toBe(false);
    expect(successor.getCheckpointStatus().restored).toBeNull();
  });

  it("does not expose clean proof when the final checkpoint write fails", async () => {
    const runtime = getMatrixRuntime();
    const open = runtime.state.openKeyedStoreV2.bind(runtime.state);
    vi.spyOn(runtime.state, "openKeyedStoreV2").mockImplementation((options) => {
      const state = open(options);
      return {
        ...state,
        register: async (...args) => {
          const [key, value] = args;
          if (
            key === "current:meta" &&
            value &&
            typeof value === "object" &&
            "cleanShutdown" in value &&
            value.cleanShutdown
          ) {
            throw new Error("checkpoint write failed");
          }
          return state.register(...args);
        },
      };
    });
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    await store.setSyncData(createSyncResponse("private-cursor"));
    await store.freezeSyncCursorPersistence();
    store.markCleanShutdown(operation);
    await expect(store.flush()).rejects.toThrow("checkpoint write failed");
    const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(successor.getCheckpointStatus().restored).toBeNull();
  });

  it.each(["generation", "storeId", "accountId"] as const)(
    "refuses restored checkpoint with corrupt %s binding",
    async (field) => {
      const previous = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      await previous.setSyncData(createSyncResponse("private-cursor"));
      await previous.freezeSyncCursorPersistence();
      previous.markCleanShutdown(operation);
      await previous.flush();
      const state = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
        "matrix",
        openMatrixSyncCacheStoreOptions(storage.root),
      );
      const meta = state.lookup("current:meta");
      if (!meta || meta.kind !== "meta" || !meta.checkpoint)
        throw new Error("Missing checkpoint fixture");
      state.register("current:meta", {
        ...meta,
        checkpoint: { ...meta.checkpoint, [field]: "wrong-binding" },
      });
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(successor.getCheckpointStatus().restored).toBeNull();
    },
  );

  it("freezes each cursor prefix before awaiting durable ingress appends", async () => {
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    const firstBarrier = createDeferred<void>();
    const firstBarrierStarted = createDeferred<void>();
    const secondBarrier = createDeferred<void>();
    const secondBarrierStarted = createDeferred<void>();
    const firstPersisted = createDeferred<string | null>();
    let barriers = 0;
    store.setPersistenceBarrier(() => {
      if (++barriers === 1) {
        firstBarrierStarted.resolve();
        return firstBarrier.promise;
      }
      secondBarrierStarted.resolve();
      return secondBarrier.promise;
    });
    const reader = createPluginStateKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      openMatrixSyncCacheStoreOptions(storage.root),
    );
    vi.spyOn(matrixStorage, "claimCurrentTokenStorageState").mockImplementation(async () => {
      const persisted = await readPersistedStoreFromStore({
        storageRootDir: storage.root,
        store: reader,
      });
      firstPersisted.resolve(persisted?.savedSync?.nextBatch ?? null);
      return true;
    });
    await store.setSyncData(createSyncResponse("first-durable-prefix"));
    const flushing = store.flush();
    try {
      await firstBarrierStarted.promise;
      await store.setSyncData(createSyncResponse("newer-unsettled-prefix"));
      firstBarrier.resolve();
      const firstCursor = await Promise.race([
        firstPersisted.promise,
        flushing.then(() => {
          throw new Error("Flush completed without publishing its first prefix");
        }),
      ]);
      expect(firstCursor).toBe("first-durable-prefix");
      await secondBarrierStarted.promise;
      const first = await readPersistedStoreFromStore({
        storageRootDir: storage.root,
        store: reader,
      });
      expect(first?.savedSync?.nextBatch).toBe("first-durable-prefix");
      secondBarrier.resolve();
      await flushing;
      const latest = await readPersistedStoreFromStore({
        storageRootDir: storage.root,
        store: reader,
      });
      expect(latest?.savedSync?.nextBatch).toBe("newer-unsettled-prefix");
      expect(barriers).toBe(2);
    } finally {
      firstBarrier.resolve();
      secondBarrier.resolve();
      await flushing;
      await store.freezeSyncCursorPersistence();
    }
  });

  it("never certifies a cursor whose durable ingress append failed", async () => {
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    await store.setSyncData(createSyncResponse("unretained"));
    const append = createDeferred<void>();
    store.setPersistenceBarrier(() => append.promise);
    const flushing = store.flush();
    append.reject(new Error("ingress append failed"));
    await expect(flushing).rejects.toThrow("ingress append failed");
    await store.freezeSyncCursorPersistence();
    const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(successor.hasSavedSync()).toBe(false);
    expect(successor.getCheckpointStatus().restored).toBeNull();
  });

  it.each(["accountId", "homeserver", "userId", "deviceId"] as const)(
    "refuses restored proof for changed %s",
    async (field) => {
      const previous = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      await previous.setSyncData(createSyncResponse("private-cursor"));
      await previous.freezeSyncCursorPersistence();
      previous.markCleanShutdown(operation);
      await previous.flush();
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, {
        ...identity,
        [field]: "other",
      });
      expect(successor.getCheckpointStatus().restored).toBeNull();
    },
  );

  it("restores exact operation proof once and never recycles it after a crash before debounce", async () => {
    const previous = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    const baseline = previous.getCheckpointStatus();
    await previous.setSyncData(createSyncResponse("private-cursor"));
    await previous.freezeSyncCursorPersistence();
    previous.markCleanShutdown(operation);
    await previous.flush();
    const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(successor.getCheckpointStatus()).toMatchObject({
      storeId: baseline.storeId,
      restored: {
        requestId: operation.requestId,
        suspensionId: operation.suspensionId,
        predecessorProcessInstanceId: operation.processInstanceId,
        accountId: identity.accountId,
        storeId: baseline.storeId,
        generation: expect.any(String),
      },
    });
    const immutable = successor.getCheckpointStatus();
    await successor.setSyncData(createSyncResponse("later-cursor"));
    expect(successor.getCheckpointStatus()).toEqual(immutable);
    // No flush: simulate a crash while the 60s cursor debounce is still pending.
    const crashedSuccessor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(crashedSuccessor.getCheckpointStatus().restored).toBeNull();
    expect(crashedSuccessor.hasSavedSyncFromCleanShutdown()).toBe(false);
    await successor.freezeSyncCursorPersistence();
    await crashedSuccessor.freezeSyncCursorPersistence();
    expect(JSON.stringify(immutable)).not.toContain("private-cursor");
  });

  it("persists a large unicode sync snapshot in bounded chunks without retaining old generations", async () => {
    const syncResponse = createSyncResponse("large-unicode-token");
    const body = 'Matrix says "hello" 🟢 '.repeat(30_000);
    syncResponse.rooms.join!["!room:example.org"]!.timeline!.events[0]!.content = {
      body,
      msgtype: "m.text",
    };

    const firstStore = await SqliteBackedMatrixSyncStore.create(storage.root);
    await firstStore.setSyncData(syncResponse);
    await firstStore.flush();

    const rows = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      openMatrixSyncCacheStoreOptions(storage.root),
    ).entries();
    const meta = rows.find((row) => row.key === "current:meta")?.value;
    expect(meta).toMatchObject({ kind: "meta" });
    expect(rows).toHaveLength((meta as { chunkCount: number }).chunkCount + 1);
    expect(rows.length).toBeLessThan(10);

    const restored = await SqliteBackedMatrixSyncStore.create(storage.root);
    const saved = await restored.getSavedSync();
    expect(saved?.roomsData.join?.["!room:example.org"]?.timeline?.events[0]?.content.body).toBe(
      body,
    );

    await firstStore.setSyncData(createSyncResponse("replacement-token"));
    await firstStore.flush();
    const replacedRows = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      openMatrixSyncCacheStoreOptions(storage.root),
    ).entries();
    const replacedMeta = replacedRows.find((row) => row.key === "current:meta")?.value;
    expect(replacedRows).toHaveLength((replacedMeta as { chunkCount: number }).chunkCount + 1);
  });

  describe("state beyond the worker read limit", () => {
    // The state worker refuses a namespace listing above 32 MiB, counting two
    // bytes per stored byte. One 18 MB generation is already past that.
    const oversizedSync = (token: string) => {
      const response = createSyncResponse(token);
      response.account_data.events.push({
        type: "com.openclaw.large",
        content: { value: "x".repeat(18_000_000) },
      });
      return response;
    };
    const storedChunkKeys = () => {
      const { db } = openOpenClawStateDatabase({ env: cacheOptions().env });
      return db
        .prepare(
          "SELECT entry_key FROM plugin_state_entries WHERE namespace = 'sync-cache' AND entry_key LIKE 'current:sync:%'",
        )
        .all()
        .map((row) => String(row.entry_key));
    };
    const readMeta = async () => {
      const meta = await asyncCache().lookup("current:meta");
      assert(meta?.kind === "meta");
      return meta;
    };

    it("persists, reloads and restores a clean checkpoint", async () => {
      const previous = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      await previous.setSyncData(oversizedSync("first-cursor"));
      await previous.flush();
      await previous.setSyncData(createSyncResponse("second-cursor"));
      await previous.flush();
      expect(storedChunkKeys()).toHaveLength((await readMeta()).chunkCount);

      const reloaded = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(reloaded.hasSavedSync()).toBe(true);
      expect(reloaded.getSyncToken()).toBe("second-cursor");

      await previous.freezeSyncCursorPersistence();
      previous.markCleanShutdown(operation);
      await previous.flush();
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(successor.getSyncToken()).toBe("second-cursor");
      expect(successor.hasSavedSyncFromCleanShutdown()).toBe(true);
      expect(successor.getCheckpointStatus().restored).toMatchObject({
        requestId: operation.requestId,
        suspensionId: operation.suspensionId,
        predecessorProcessInstanceId: operation.processInstanceId,
        storeId: previous.getCheckpointStatus().storeId,
      });
      const saved = await successor.getSavedSync();
      expect(JSON.stringify(saved?.accountData).length).toBeGreaterThan(18_000_000);
    });

    it("restores an exact checkpoint from a full namespace without sweeping it", async () => {
      vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", undefined);
      const { db } = openOpenClawStateDatabase({ env: cacheOptions().env });
      const cap = cacheOptions().maxEntries;
      db.prepare(
        'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) SELECT \'matrix\', \'sync-cache\', \'current:sync:orphan:\' || i, \'{"kind":"sync-chunk","index":0,"data":"stale"}\', i + 1, NULL FROM n',
      ).run(cap);
      const orphans = () =>
        storedChunkKeys()
          .filter((key) => key.startsWith("current:sync:orphan:"))
          .map((key) => Number(key.split(":").at(-1)))
          .toSorted((a, b) => a - b);

      const previous = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      await previous.setSyncData(oversizedSync("first-cursor"));
      await previous.flush();
      const { chunkCount } = await readMeta();
      expect(chunkCount).toBeGreaterThan(64);
      // Only the row cap removes old rows, oldest first: one per inserted row.
      expect(orphans()).toHaveLength(cap - chunkCount - 1);
      expect(orphans()[0]).toBe(chunkCount + 1);

      for (const token of ["second-cursor", "third-cursor", "fourth-cursor"]) {
        await previous.setSyncData(createSyncResponse(token));
        await previous.flush();
      }
      // Deleting its own previous generation leaves room for the next one.
      const settled = orphans().length;
      expect(settled).toBeGreaterThanOrEqual(cap - 2 * (chunkCount + 1));

      await previous.freezeSyncCursorPersistence();
      previous.markCleanShutdown(operation);
      await previous.flush();
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(successor.getSyncToken()).toBe("fourth-cursor");
      expect(successor.getCheckpointStatus().restored).toMatchObject({
        requestId: operation.requestId,
        suspensionId: operation.suspensionId,
        predecessorProcessInstanceId: operation.processInstanceId,
        storeId: previous.getCheckpointStatus().storeId,
      });
      const saved = await successor.getSavedSync();
      expect(JSON.stringify(saved?.accountData).length).toBeGreaterThan(18_000_000);
      expect(orphans()).toHaveLength(settled);
    });

    it("recovers a namespace that failed persists already filled with orphans", async () => {
      vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", "1");
      // Seed rows directly: like a replacement process, this one has never
      // written the namespace and does not know which chunks are orphaned.
      const { db } = openOpenClawStateDatabase({ env: cacheOptions().env });
      const insert = db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES ('matrix', 'sync-cache', ?, ?, 1, NULL)",
      );
      const syncJson = JSON.stringify({
        nextBatch: "published-before-prune-failed",
        accountData: [],
        roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
      });
      insert.run(
        "current:sync:published:0",
        JSON.stringify({ kind: "sync-chunk", index: 0, data: syncJson }),
      );
      insert.run(
        "current:meta",
        JSON.stringify({
          kind: "meta",
          version: 1,
          generation: "published",
          chunkCount: 1,
          syncDigest: createHash("sha256").update(syncJson).digest("hex"),
          cleanShutdown: false,
          storeId: "store-before-upgrade",
          identity,
        }),
      );
      for (let index = 0; index < 80; index += 1) {
        insert.run(
          `current:sync:orphan${index % 4}:${index}`,
          JSON.stringify({ kind: "sync-chunk", index, data: "x".repeat(256_000) }),
        );
      }

      const upgraded = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(upgraded.hasSavedSync()).toBe(true);
      expect(upgraded.getSyncToken()).toBe("published-before-prune-failed");
      expect(upgraded.getCheckpointStatus()).toMatchObject({
        storeId: "store-before-upgrade",
        restored: null,
      });

      await upgraded.setSyncData(createSyncResponse("first-persist-on-fix"));
      await upgraded.flush();
      const { generation, chunkCount } = await readMeta();
      const keys = storedChunkKeys();
      expect(keys).toHaveLength(chunkCount);
      expect(keys.every((key) => key.startsWith(`current:sync:${generation}:`))).toBe(true);

      await upgraded.freezeSyncCursorPersistence();
      upgraded.markCleanShutdown(operation);
      await upgraded.flush();
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(successor.getCheckpointStatus().restored).toMatchObject({
        requestId: operation.requestId,
      });
    });
  });

  it("keeps the snapshot when a later persist reuses the checkpoint generation", async () => {
    const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    await store.setSyncData(createSyncResponse("clean-cursor"));
    store.markCleanShutdown(operation);
    await store.flush();
    await store.setSyncData(createSyncResponse("cursor-after-checkpoint"));
    await store.flush();

    const reloaded = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
    expect(reloaded.hasSavedSync()).toBe(true);
    expect(reloaded.getSyncToken()).toBe("cursor-after-checkpoint");
    expect(reloaded.getCheckpointStatus().restored).toBeNull();
  });

  describe("orphan cleanup during shutdown", () => {
    beforeEach(() => {
      vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", "1");
    });

    const orphanKeys = () => {
      const { db } = openOpenClawStateDatabase({ env: cacheOptions().env });
      return db
        .prepare(
          "SELECT entry_key FROM plugin_state_entries WHERE entry_key LIKE 'current:sync:orphan:%'",
        )
        .all();
    };
    const seedOrphans = () => {
      const { db } = openOpenClawStateDatabase({ env: cacheOptions().env });
      const insert = db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES ('matrix', 'sync-cache', ?, ?, 1, NULL)",
      );
      for (let index = 0; index < 40; index += 1) {
        insert.run(
          `current:sync:orphan:${index}`,
          JSON.stringify({ kind: "sync-chunk", index, data: "stale" }),
        );
      }
    };
    const interceptChunkDeletes = (beforeDelete: (key: string) => void) => {
      const runtime = getMatrixRuntime();
      const openKeyedStore = runtime.state.openKeyedStoreV2.bind(runtime.state);
      vi.spyOn(runtime.state, "openKeyedStoreV2").mockImplementation((options) => {
        const store = openKeyedStore(options);
        return {
          ...store,
          delete: async (key, opts) => {
            if (key.startsWith("current:sync:")) {
              beforeDelete(key);
            }
            return store.delete(key, opts);
          },
        };
      });
    };
    const expectCleanRestore = async (store: SqliteBackedMatrixSyncStore, token: string) => {
      store.markCleanShutdown(operation);
      await store.flush();
      const successor = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      expect(successor.getSyncToken()).toBe(token);
      expect(successor.getCheckpointStatus().restored).toMatchObject({
        requestId: operation.requestId,
      });
    };

    it("stops a running sweep as soon as the store freezes", async () => {
      seedOrphans();
      let freezing: Promise<void> | undefined;
      const deleted: string[] = [];
      interceptChunkDeletes((key) => {
        deleted.push(key);
        freezing ??= store.freezeSyncCursorPersistence();
      });
      const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      await store.setSyncData(createSyncResponse("swept-cursor"));
      await store.flush();
      expect(freezing).toBeDefined();
      await freezing;

      expect(deleted).toHaveLength(1);
      expect(orphanKeys()).toHaveLength(39);
      await expectCleanRestore(store, "swept-cursor");
    });

    it("keeps a saved snapshot and its checkpoint when cleanup fails, then retries", async () => {
      seedOrphans();
      let failing = false;
      interceptChunkDeletes(() => {
        if (failing) {
          throw new Error("cleanup unavailable");
        }
      });
      const store = await SqliteBackedMatrixSyncStore.create(storage.root, identity);
      failing = true;
      await store.setSyncData(createSyncResponse("sweep-failed"));
      await expect(store.flush()).resolves.toBeUndefined();
      expect(orphanKeys()).toHaveLength(40);

      failing = false;
      await store.setSyncData(createSyncResponse("sweep-retried"));
      await store.flush();
      expect(orphanKeys()).toHaveLength(0);

      // Deleting the previous generation is cleanup too.
      failing = true;
      await store.setSyncData(createSyncResponse("previous-delete-failed"));
      await store.freezeSyncCursorPersistence();
      await expectCleanRestore(store, "previous-delete-failed");
    });
  });

  const operation = {
    requestId: "release-1",
    suspensionId: "suspend-1",
    processInstanceId: "process-before",
  };

  const identity = {
    accountId: "admin",
    homeserver: "https://matrix.example.org",
    userId: "@admin:example.org",
    deviceId: "device",
  };
});
const userId = "@recipient:example.org";
const roomId = "!verification:example.org";
const cachedEventId = "$completed-verification";
const liveEventId = "$fresh-verification";
function verificationSync(nextBatch: string, eventId: string): ISyncResponse {
  const event = {
    event_id: eventId,
    sender: "@sender:example.org",
    origin_server_ts: 1,
    type: "m.room.message",
    content: {
      msgtype: "m.key.verification.request",
      body: "Verification request",
      to: userId,
      from_device: "SENDER",
      methods: ["m.sas.v1"],
    },
  };
  return matrixSyncResponse(nextBatch, roomId, event, "pagination-cursor");
}
async function ingressFixture(root: string) {
  const store = await SqliteBackedMatrixSyncStore.create(root);
  const client = new MatrixClient("https://example.org", "fixture-token", { syncStore: store });
  return { store, client, entered: createDeferred<void>(), release: createDeferred<void>() };
}
async function expectCursor(root: string, store: SqliteBackedMatrixSyncStore, token: string) {
  await store.flush();
  expect(store.getSyncToken()).toBe(token);
  await expect((await SqliteBackedMatrixSyncStore.create(root)).getSavedSyncToken()).resolves.toBe(
    token,
  );
}
describe("Matrix SDK sync-cache verification routing", () => {
  const storage = useSyncStoreFixture("openclaw-matrix-sync-sdk-", true);
  it.each([false, true])("routes live crypto: cache=%s", async (hasCache) => {
    if (hasCache) {
      const seed = await SqliteBackedMatrixSyncStore.create(storage.root);
      await seed.setSyncData(verificationSync("saved-cursor", cachedEventId));
      seed.markCleanShutdown();
      await seed.flush();
      await closeOpenClawStateDatabaseAsync();
      resetPluginStateStoreForTests();
    }
    const store = await SqliteBackedMatrixSyncStore.create(storage.root);
    expect(store.hasSavedSyncFromCleanShutdown()).toBe(hasCache);
    await expect(store.getSavedSyncToken()).resolves.toBe(hasCache ? "saved-cursor" : null);
    const cachedPrepared = createDeferred<void>();
    if (!hasCache) {
      cachedPrepared.resolve();
    }
    const stopped = createDeferred<void>();
    const failed = createDeferred<never>();
    const events: Array<string | undefined> = [];
    const syncRequests: Array<string | null> = [];
    const unexpectedRequests: string[] = [];
    const fetchFixture: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://example.org");
      const endpoint = url.pathname;
      if (endpoint === "/.well-known/matrix/client") {
        return Response.json({}, { status: 404 });
      }
      const fixtures: Record<string, unknown> = {
        "/versions": { versions: ["v1.11"], unstable_features: {} },
        "/capabilities": { capabilities: {} },
        "/pushrules/": {
          global: { override: [], content: [], room: [], sender: [], underride: [] },
        },
        "/filter": { filter_id: "fixture-filter" },
        "/keys/upload": { one_time_key_counts: { signed_curve25519: 100 } },
        "/keys/query": { device_keys: {}, failures: {} },
      };
      const fixture = Object.entries(fixtures).find(([suffix]) => endpoint.endsWith(suffix));
      if (fixture) {
        return Response.json(fixture[1]);
      }
      if (endpoint.endsWith("/rtc/transports") || endpoint.endsWith("/room_keys/version")) {
        return Response.json({ errcode: "M_NOT_FOUND", error: "Not configured" }, { status: 404 });
      }
      if (endpoint.endsWith("/sync")) {
        syncRequests.push(url.searchParams.get("since"));
        await cachedPrepared.promise;
        return Response.json(verificationSync("fresh-cursor", liveEventId));
      }
      unexpectedRequests.push(endpoint);
      const error = new Error(`Unexpected fixture request: ${endpoint}`);
      failed.reject(error);
      throw error;
    };
    vi.stubGlobal("fetch", fetchFixture);
    const client = createClient({
      baseUrl: "https://example.org",
      userId,
      deviceId: "RECIPIENT",
      accessToken: "test-token",
      fetchFn: fetchFixture,
      store,
    });
    const cryptoInput = vi
      .spyOn(RustCrypto.prototype, "onLiveEventFromSync")
      .mockResolvedValue(undefined);
    client.on(ClientEvent.Event, (event) => events.push(event.getId()));
    client.on(ClientEvent.SyncUnexpectedError, (error) => failed.reject(error));
    client.on(ClientEvent.Sync, (state, _previous, data) => {
      if (state === SyncState.Prepared && data?.fromCache) {
        cachedPrepared.resolve();
      }
      if (state === SyncState.Syncing) {
        client.stopClient();
      }
      if (state === SyncState.Stopped) {
        stopped.resolve();
      }
    });
    let started = false;
    try {
      await client.initRustCrypto({ useIndexedDB: false });
      await client.startClient();
      started = true;
      await Promise.race([stopped.promise, failed.promise]);
      expect(unexpectedRequests).toEqual([]);
      expect(syncRequests).toEqual([hasCache ? "saved-cursor" : null]);
      expect(events).toEqual(hasCache ? [cachedEventId, liveEventId] : [liveEventId]);
      expect(
        client
          .getRoom(roomId)
          ?.getLiveTimeline()
          .getEvents()
          .map((event) => event.getId()),
      ).toEqual(events);
      expect(store.getSyncToken()).toBe("fresh-cursor");
      expect(cryptoInput.mock.calls.map(([event]) => event.getId())).toEqual([liveEventId]);
    } finally {
      client.stopClient();
      if (started) {
        await stopped.promise;
      }
      await store.flush();
    }
  });
});
describe("Matrix sync ingress admission", () => {
  const storage = useSyncStoreFixture("openclaw-matrix-sync-ingress-");
  it("holds the cursor until admission and reports failure without losing the previous cursor", async () => {
    const { store, client, entered, release } = await ingressFixture(storage.root);
    const failure = new Error("ingress storage unavailable");
    const errors: Error[] = [];
    const savedSyncContexts: boolean[] = [];
    client.on("sync.unexpected_error", (error) => errors.push(error));
    const dispose = await client.bindSyncIngress(async (sync, { hasSavedSync }) => {
      savedSyncContexts.push(hasSavedSync);
      if (sync.next_batch === "rejected-cursor") {
        throw failure;
      }
      entered.resolve();
      await release.promise;
    });
    let pending: Promise<void> | undefined;
    try {
      store.setSyncToken("accepted-cursor");
      pending = store.setSyncData(verificationSync("accepted-cursor", liveEventId));
      await entered.promise;
      await store.flush();
      expect(store.getSyncToken()).toBeNull();
      expect((await SqliteBackedMatrixSyncStore.create(storage.root)).hasSavedSync()).toBe(false);
      release.resolve();
      await pending;
      await expectCursor(storage.root, store, "accepted-cursor");
      store.setSyncToken("rejected-cursor");
      await expect(
        store.setSyncData(verificationSync("rejected-cursor", "$rejected")),
      ).rejects.toBe(failure);
      await expectCursor(storage.root, store, "accepted-cursor");
      expect(savedSyncContexts).toEqual([false, false]);
      expect(errors).toEqual([failure]);
    } finally {
      release.resolve();
      await pending;
      dispose();
      await client.stopWithoutPersist();
    }
  });
  it("joins an admitted write during shutdown without publishing its frozen cursor", async () => {
    const seed = await SqliteBackedMatrixSyncStore.create(storage.root);
    await seed.setSyncData(verificationSync("previous-cursor", cachedEventId));
    seed.setSyncToken("previous-cursor");
    await seed.flush();
    const { store, client, entered, release } = await ingressFixture(storage.root);
    const admittedBatches: string[] = [];
    const dispose = await client.bindSyncIngress(async (sync, { hasSavedSync }) => {
      admittedBatches.push(sync.next_batch);
      expect(hasSavedSync).toBe(true);
      if (sync.next_batch === "previous-cursor") {
        return;
      }
      entered.resolve();
      await release.promise;
    });
    let pending: Promise<void> | undefined;
    let freeze: Promise<void> | undefined;
    try {
      store.setSyncToken("shutdown-cursor");
      pending = store.setSyncData(verificationSync("shutdown-cursor", liveEventId));
      await entered.promise;
      let frozen = false;
      freeze = store.freezeSyncCursorPersistence().then(() => {
        frozen = true;
      });
      await Promise.resolve();
      expect(frozen).toBe(false);
      release.resolve();
      await Promise.all([pending, freeze]);
      store.markCleanShutdown();
      await expectCursor(storage.root, store, "previous-cursor");
      expect(admittedBatches).toEqual(["previous-cursor", "shutdown-cursor"]);
    } finally {
      release.resolve();
      await Promise.all([pending, freeze]);
      dispose();
      await client.stopWithoutPersist();
    }
  });
});
