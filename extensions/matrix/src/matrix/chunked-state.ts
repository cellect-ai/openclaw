import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// Rows hold up to 256 KB of JSON, so one batch stays well below the state worker's
// 32 MiB read limit however large the namespace grows.
const MATRIX_STATE_CHUNK_BATCH_ROWS = 32;

export function chunkMatrixStateJson(
  value: string,
  maxBytes: number,
  maxChunks: number,
  limitMessage: string,
): string[] {
  if (value.length === 0) {
    return [];
  }
  const totalBytes = Buffer.byteLength(value, "utf8");
  if (totalBytes <= maxBytes) {
    if (maxChunks <= 0) {
      throw new Error(limitMessage);
    }
    return [value];
  }
  const chunks: string[] = [];
  if (totalBytes === value.length) {
    // Pure ASCII fast path: 1 UTF-16 code unit === 1 UTF-8 byte; zero-copy slicing.
    const needed = Math.ceil(value.length / maxBytes);
    if (needed > maxChunks) {
      throw new Error(limitMessage);
    }
    for (let offset = 0; offset < value.length; offset += maxBytes) {
      chunks.push(value.slice(offset, offset + maxBytes));
    }
    return chunks;
  }
  // Mixed UTF-8 path: scan tight ASCII runs via charCodeAt() without per-char
  // codePointAt() or multi-branch overhead, only decoding UTF-16 surrogates on
  // non-ASCII code units.
  const len = value.length;
  let chunkStart = 0;
  let currentBytes = 0;
  for (let index = 0; index < len;) {
    const remaining = maxBytes - currentBytes;
    if (remaining > 0) {
      const runStart = index;
      const runLimit = index + remaining < len ? index + remaining : len;
      while (index < runLimit && value.charCodeAt(index) < 0x80) {
        index += 1;
      }
      currentBytes += index - runStart;
      if (index >= len) {
        break;
      }
      if (currentBytes >= maxBytes) {
        if (chunks.length >= maxChunks) {
          throw new Error(limitMessage);
        }
        chunks.push(value.slice(chunkStart, index));
        chunkStart = index;
        currentBytes = 0;
        continue;
      }
    }
    const unit = value.charCodeAt(index);
    let charBytes: number;
    let step = 1;
    if (unit < 0x80) {
      charBytes = 1;
    } else if (unit < 0x800) {
      charBytes = 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < len) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (index > chunkStart && currentBytes + charBytes > maxBytes) {
      if (chunks.length >= maxChunks) {
        throw new Error(limitMessage);
      }
      chunks.push(value.slice(chunkStart, index));
      chunkStart = index;
      currentBytes = 0;
    }
    currentBytes += charBytes;
    index += step;
  }
  if (chunkStart < len) {
    if (chunks.length >= maxChunks) {
      throw new Error(limitMessage);
    }
    chunks.push(value.slice(chunkStart));
  }
  return chunks;
}

export async function readMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "lookup" | "lookupMany">,
  keys: string[],
  kind: string,
): Promise<string[] | null> {
  const chunks: string[] = [];
  let records: Awaited<ReturnType<NonNullable<typeof store.lookupMany>>> | undefined;
  for (let index = 0; index < keys.length; index += 1) {
    const batchIndex = index % MATRIX_STATE_CHUNK_BATCH_ROWS;
    if (batchIndex === 0) {
      records = await store.lookupMany?.(keys.slice(index, index + MATRIX_STATE_CHUNK_BATCH_ROWS));
    }
    const result = records?.[batchIndex];
    if (result && !result.ok) {
      throw result.error;
    }
    const chunk = records ? result?.value : await store.lookup(keys[index]!);
    if (
      !isRecord(chunk) ||
      chunk.kind !== kind ||
      chunk.index !== index ||
      typeof chunk.data !== "string"
    ) {
      return null;
    }
    chunks.push(chunk.data);
  }
  return chunks;
}

/** Store every chunk before the metadata that makes the generation current. */
export async function publishMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "register">,
  rows: {
    chunks: { key: string; value: T }[];
    meta: { key: string; value: T };
  },
): Promise<void> {
  for (const row of rows.chunks) {
    await store.register(row.key, row.value);
  }
  await store.register(rows.meta.key, rows.meta.value);
}

export async function writeMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "register" | "entries" | "entriesInKeyRange" | "delete">,
  rows: Parameters<typeof publishMatrixStateChunks<T>>[1],
  chunkKeyPrefix: string,
): Promise<void> {
  await publishMatrixStateChunks(store, rows);
  await pruneMatrixStateChunks(
    store,
    rows.chunks.map((row) => row.key),
    chunkKeyPrefix,
  );
}

/** Returns false when a limit, a stop or a recent chunk left stale rows behind. */
export async function pruneMatrixStateChunks<T>(
  store: Pick<PluginStateKeyedStore<T>, "entries" | "entriesInKeyRange" | "delete">,
  retainedKeys: string[],
  chunkKeyPrefix: string,
  options: { maxBatches?: number; createdBefore?: number; shouldStop?: () => boolean } = {},
): Promise<boolean> {
  const { maxBatches = Infinity, createdBefore = Infinity, shouldStop } = options;
  const nextChunkKeys = new Set(retainedKeys);
  let complete = true;
  const deleteStale = async (rows: { key: string; createdAt: number }[]): Promise<boolean> => {
    for (const { key, createdAt } of rows) {
      if (!key.startsWith(chunkKeyPrefix) || nextChunkKeys.has(key)) {
        continue;
      }
      if (createdAt >= createdBefore) {
        complete = false;
        continue;
      }
      if (shouldStop?.()) {
        return false;
      }
      await store.delete(key);
    }
    return true;
  };
  if (!store.entriesInKeyRange) {
    return (await deleteStale(await store.entries())) && complete;
  }
  // Prefixes end in ASCII ":", so the next code unit bounds exactly their keys.
  const keyEndExclusive =
    chunkKeyPrefix.slice(0, -1) +
    String.fromCharCode(chunkKeyPrefix.charCodeAt(chunkKeyPrefix.length - 1) + 1);
  let lastKey: string | undefined;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (shouldStop?.()) {
      return false;
    }
    const rows = await store.entriesInKeyRange({
      keyStartInclusive: lastKey ?? chunkKeyPrefix,
      keyEndExclusive,
      limit: MATRIX_STATE_CHUNK_BATCH_ROWS,
      exclusiveStart: lastKey !== undefined,
    });
    if (!(await deleteStale(rows))) {
      return false;
    }
    if (rows.length < MATRIX_STATE_CHUNK_BATCH_ROWS) {
      return complete;
    }
    lastKey = rows.at(-1)!.key;
  }
  return false;
}
