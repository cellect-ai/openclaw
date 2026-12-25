import {
  createPluginStateKeyedStoreV2ForTests,
  createPluginStateSyncKeyedStoreForTests,
  openOpenClawStateDatabase,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, expect, it, vi } from "vitest";
import {
  MATRIX_SYNC_CACHE_VERSION,
  openMatrixSyncCacheStoreOptions,
  readPersistedStoreFromStore,
  writeMatrixSyncCacheStateToStore,
  type MatrixSyncCacheRecord,
  type PersistedMatrixSyncStore,
} from "./sync-cache-state.js";
import { useSyncStoreFixture } from "./sync-store.test-support.js";

const fixture = useSyncStoreFixture("matrix-sync-cache-state-");

afterEach(() => {
  vi.unstubAllEnvs();
});

it("keeps a committed snapshot across equal flushes and publishes only changed shutdown metadata", async () => {
  const options = openMatrixSyncCacheStoreOptions(fixture.root);
  const openStore = () => {
    const sqlite = createPluginStateSyncKeyedStoreForTests<MatrixSyncCacheRecord>(
      "matrix",
      options,
    );
    return {
      lookup: async (key: string) => sqlite.lookup(key),
      entries: async () => sqlite.entries(),
      register: async (key: string, value: MatrixSyncCacheRecord) => sqlite.register(key, value),
      delete: async (key: string) => sqlite.delete(key),
    };
  };
  const sqlite = openStore();
  const store = {
    ...sqlite,
    register: vi.fn(sqlite.register),
    delete: vi.fn(sqlite.delete),
  };
  const savedSync: NonNullable<PersistedMatrixSyncStore["savedSync"]> = {
    nextBatch: "committed-token",
    roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
    accountData: [{ type: "m.synthetic", content: { body: "cache fixture ".repeat(5_000) } }],
  };
  const flush = async (cleanShutdown: boolean) =>
    await writeMatrixSyncCacheStateToStore({
      storageRootDir: fixture.root,
      store,
      payload: { version: MATRIX_SYNC_CACHE_VERSION, savedSync, cleanShutdown },
    });
  await flush(false);
  store.register.mockClear();
  store.delete.mockClear();

  await flush(false);
  await flush(false);
  await flush(true);

  expect(store.register.mock.calls.map(([key]) => key)).toEqual(["current:meta"]);
  expect(store.delete).not.toHaveBeenCalled();
  await closeOpenClawStateDatabaseAsync();
  const read = () =>
    readPersistedStoreFromStore({
      storageRootDir: fixture.root,
      store: openStore(),
    });
  await expect(read()).resolves.toMatchObject({ savedSync, cleanShutdown: true });

  const missing = (await sqlite.entries()).find(({ value }) => value.kind === "sync-chunk");
  expect(missing).toBeDefined();
  await sqlite.delete(missing!.key);
  await flush(true);
  await expect(read()).resolves.toMatchObject({ savedSync, cleanShutdown: true });
});

it("leaves chunks another process may still be publishing until they age out", async () => {
  vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", "1");
  const options = openMatrixSyncCacheStoreOptions(fixture.root);
  const store = createPluginStateKeyedStoreV2ForTests<MatrixSyncCacheRecord>("matrix", options, {
    assertCurrent() {},
  });
  const { db } = openOpenClawStateDatabase({ env: options.env });
  db.prepare(
    "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES ('matrix', 'sync-cache', 'current:sync:abandoned:0', ?, 1, NULL)",
  ).run(JSON.stringify({ kind: "sync-chunk", index: 0, data: "stale" }));
  await store.register("current:sync:unpublished:0", {
    kind: "sync-chunk",
    index: 0,
    data: "in flight",
  });
  const flush = () =>
    writeMatrixSyncCacheStateToStore({
      storageRootDir: fixture.root,
      store,
      payload: {
        version: MATRIX_SYNC_CACHE_VERSION,
        savedSync: {
          nextBatch: "token",
          roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
          accountData: [],
        },
      },
    });

  await flush();
  await expect(store.lookup("current:sync:abandoned:0")).resolves.toBeUndefined();
  await expect(store.lookup("current:sync:unpublished:0")).resolves.toBeDefined();

  const later = Date.now() + 60 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  await flush();
  await expect(store.lookup("current:sync:unpublished:0")).resolves.toBeUndefined();
});

it.each([undefined, "", "0", "false"])(
  "keeps old chunks and deletes only its own previous generation when the sweep switch is %j",
  async (value) => {
    vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", value);
    const options = openMatrixSyncCacheStoreOptions(fixture.root);
    const store = createPluginStateKeyedStoreV2ForTests<MatrixSyncCacheRecord>("matrix", options, {
      assertCurrent() {},
    });
    const { db } = openOpenClawStateDatabase({ env: options.env });
    db.prepare(
      "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at, expires_at) VALUES ('matrix', 'sync-cache', 'current:sync:abandoned:0', ?, 1, NULL)",
    ).run(JSON.stringify({ kind: "sync-chunk", index: 0, data: "stale" }));
    const deleteRow = vi.fn(store.delete);
    const flush = async (nextBatch: string) => {
      await writeMatrixSyncCacheStateToStore({
        storageRootDir: fixture.root,
        store: { ...store, delete: deleteRow },
        payload: {
          version: MATRIX_SYNC_CACHE_VERSION,
          savedSync: {
            nextBatch,
            roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
            accountData: [],
          },
        },
      });
      const meta = await store.lookup("current:meta");
      return meta?.kind === "meta" ? `current:sync:${meta.generation}:0` : "";
    };

    const first = await flush("first");
    expect(deleteRow).not.toHaveBeenCalled();
    const second = await flush("second");
    expect(deleteRow.mock.calls.map(([key]) => key)).toEqual([first]);
    expect((await store.entries()).map(({ key }) => key).toSorted()).toEqual(
      ["current:meta", "current:sync:abandoned:0", second].toSorted(),
    );
  },
);

it("skips the sweep on a clean shutdown", async () => {
  vi.stubEnv("OPENCLAW_MATRIX_SYNC_CACHE_SWEEP", "1");
  const store = createPluginStateKeyedStoreV2ForTests<MatrixSyncCacheRecord>(
    "matrix",
    openMatrixSyncCacheStoreOptions(fixture.root),
    { assertCurrent() {} },
  );
  const entriesInKeyRange = vi.fn(store.entriesInKeyRange);
  const deleteRow = vi.fn(store.delete);
  const flush = (cleanShutdown: boolean) =>
    writeMatrixSyncCacheStateToStore({
      storageRootDir: fixture.root,
      store: { ...store, entriesInKeyRange, delete: deleteRow },
      payload: {
        version: MATRIX_SYNC_CACHE_VERSION,
        savedSync: {
          nextBatch: "token",
          roomsData: { join: {}, invite: {}, leave: {}, knock: {} },
          accountData: [],
        },
        cleanShutdown,
      },
    });

  await flush(true);
  expect(entriesInKeyRange).not.toHaveBeenCalled();
  expect(deleteRow).not.toHaveBeenCalled();
  await expect(
    readPersistedStoreFromStore({ storageRootDir: fixture.root, store }),
  ).resolves.toMatchObject({ savedSync: { nextBatch: "token" }, cleanShutdown: true });

  await flush(false);
  expect(entriesInKeyRange).toHaveBeenCalled();
});
