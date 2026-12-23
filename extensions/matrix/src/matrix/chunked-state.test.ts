import type { PluginStateKeyRange } from "openclaw/plugin-sdk/plugin-state-runtime";
import { expect, it, vi } from "vitest";
import {
  chunkMatrixStateJson,
  pruneMatrixStateChunks,
  readMatrixStateChunks,
  writeMatrixStateChunks,
} from "./chunked-state.js";

const rows = {
  chunks: [
    { key: "chunk:new:0", value: "first" },
    { key: "chunk:new:1", value: "second" },
  ],
  meta: { key: "meta", value: "new" },
};

function createStore(beforeRegister?: (key: string) => Promise<void>) {
  const values = new Map([
    ["meta", "old"],
    ["chunk:old:0", "previous"],
    ["unrelated", "retained"],
  ]);
  return {
    values,
    store: {
      register: vi.fn(async (key: string, value: string) => {
        await beforeRegister?.(key);
        values.set(key, value);
      }),
      entries: vi.fn(async () => [...values].map(([key, value]) => ({ key, value, createdAt: 0 }))),
      entriesInKeyRange: vi.fn(async (range: PluginStateKeyRange) =>
        [...values]
          .filter(
            ([key]) =>
              (range.exclusiveStart
                ? key > range.keyStartInclusive
                : key >= range.keyStartInclusive) && key < range.keyEndExclusive,
          )
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, range.limit)
          .map(([key, value]) => ({ key, value, createdAt: 0 })),
      ),
      delete: vi.fn(async (key: string) => values.delete(key)),
    },
  };
}

it.each(["chunk:new:1", "meta"])(
  "retains the published generation when writing %s fails",
  async (failedKey) => {
    const failure = new Error("write failed");
    const { values, store } = createStore(async (key) => {
      if (key === failedKey) {
        throw failure;
      }
    });

    await expect(writeMatrixStateChunks(store, rows, "chunk:")).rejects.toBe(failure);

    expect(values.get("meta")).toBe("old");
    expect(values.get("chunk:old:0")).toBe("previous");
    expect(store.entriesInKeyRange).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  },
);

it("waits for every chunk before publishing metadata and removing the old generation", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { values, store } = createStore(async (key) => {
    if (key === "chunk:new:1") {
      started.resolve();
      await release.promise;
    }
  });
  const writing = writeMatrixStateChunks(store, rows, "chunk:");
  try {
    await started.promise;
    expect(values.get("meta")).toBe("old");
    expect(values.get("chunk:old:0")).toBe("previous");
    expect(store.entriesInKeyRange).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await writing;
  }

  expect(values).toEqual(
    new Map([
      ["meta", "new"],
      ["unrelated", "retained"],
      ["chunk:new:0", "first"],
      ["chunk:new:1", "second"],
    ]),
  );
});

it("prunes in bounded batches, keeps retained rows and resumes after a capped pass", async () => {
  const { values, store } = createStore();
  const retained = ["chunk:a:0", "chunk:m:0", "chunk:z:0"];
  for (const key of retained) {
    values.set(key, "current");
  }
  for (let index = 0; index < 150; index += 1) {
    values.set(`chunk:m:stale-${index}`, "orphan");
  }
  values.set("chunk;outside", "retained");

  await expect(pruneMatrixStateChunks(store, retained, "chunk:", { maxBatches: 2 })).resolves.toBe(
    false,
  );
  const remaining = values.size;
  expect(remaining).toBeGreaterThan(90);
  await expect(pruneMatrixStateChunks(store, retained, "chunk:")).resolves.toBe(true);

  expect([...values.keys()].toSorted()).toEqual(
    ["meta", "unrelated", "chunk;outside", ...retained].toSorted(),
  );
  expect(store.entries).not.toHaveBeenCalled();
  for (const [range] of store.entriesInKeyRange.mock.calls) {
    expect(range.limit).toBeLessThanOrEqual(32);
  }
});

it("reads chunks in bounded lookups and preserves their order", async () => {
  const keys = Array.from({ length: 70 }, (_, index) => `chunk:new:${index}`);
  const lookupMany = vi.fn(async (batch: readonly string[]) =>
    batch.map((key) => {
      const index = keys.indexOf(key);
      return { ok: true as const, value: { kind: "chunk", index, data: `${index},` } };
    }),
  );
  const chunks = await readMatrixStateChunks({ lookup: vi.fn(), lookupMany }, keys, "chunk");

  expect(chunks?.join("")).toBe(keys.map((_, index) => `${index},`).join(""));
  expect(lookupMany.mock.calls.map(([batch]) => batch.length)).toEqual([32, 32, 6]);
});

it("chunks UTF-8 strings on code-point boundaries and enforces chunk limits", () => {
  expect(chunkMatrixStateJson("", 10, 5, "too large")).toEqual([]);
  expect(chunkMatrixStateJson("hello", 10, 5, "too large")).toEqual(["hello"]);
  // 4-byte emoji ("🦞") must never be split mid-sequence.
  const emojis = "a🦞b🦞c";
  const chunks = chunkMatrixStateJson(emojis, 5, 10, "too large");
  expect(chunks).toEqual(["a🦞", "b🦞", "c"]);
  expect(chunks.join("")).toBe(emojis);
  for (const chunk of chunks) {
    expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(5);
  }
  // A single character wider than maxBytes still emits whole without looping.
  expect(chunkMatrixStateJson("🦞x", 2, 5, "too large")).toEqual(["🦞", "x"]);
  expect(() => chunkMatrixStateJson("abcdef", 2, 2, "too large")).toThrow("too large");
});
