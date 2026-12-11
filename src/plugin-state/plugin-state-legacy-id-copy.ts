// A plugin renamed with manifest `legacyPluginIds` keeps its bounded keyed state:
// plugin state rows are keyed by (plugin id, namespace, key), so without this the
// renamed plugin would open empty namespaces. Remove with the rename's compat window.
//
// Stuck namespace (the open keeps failing with "legacy plugin state copy failed"):
// a failed copy commits nothing, so there is no marker and the next open retries.
// To open the namespace without copying, stop the gateway and record the decision
// by hand; the next open then snapshots the legacy rows and changes nothing:
//   INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at)
//   VALUES ('cellect', 'legacy-plugin-id-copies', '<namespace>',
//           '{"from":null,"rows":0,"decidedAt":0}', CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER));
// To decide again instead (copies only while the new namespace is empty):
//   DELETE FROM plugin_state_entries
//   WHERE plugin_id = 'cellect' AND namespace = 'legacy-plugin-id-copies' AND entry_key = '<namespace>';
// The database is <state dir>/state/openclaw.sqlite (host: /root/.openclaw/state/openclaw.sqlite).

import { createHash } from "node:crypto";
import { coerceRequiredSqliteNumber, normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { invalidatePluginStateMutation } from "./plugin-state-operation-epochs.js";
import { runWriteTransaction } from "./plugin-state-store.database.js";
import {
  countLivePluginStateNamespaceEntries,
  deletePluginStateEntry,
  iteratePluginStateEntries,
  parseStoredJson,
  selectPluginStateEntry,
  type PluginStateDatabase,
} from "./plugin-state-store.kernel.js";
import { registerPluginStateEntry } from "./plugin-state-store.retention.js";
import type {
  OpenAsyncKeyedStoreOptions,
  PluginStateOverflowPolicy,
} from "./plugin-state-store.types.js";
import { prepareKeyedStoreOptions } from "./plugin-state-store.validation.js";

/** Marker rows live beside the plugin's own namespaces and never expire. */
export const LEGACY_PLUGIN_ID_COPY_NAMESPACE = "legacy-plugin-id-copies";

const log = createSubsystemLogger("plugin-state/legacy-id-copy");
const copiedThisProcess = new Set<string>();

type CopyParams = {
  pluginId: string;
  legacyPluginIds: readonly string[] | undefined;
  options: OpenAsyncKeyedStoreOptions;
  env?: NodeJS.ProcessEnv;
};

/** Per legacy key: digest of its value and its expiry when last carried over. */
type LegacySnapshot = Record<string, [digest: string, expiresAt: number | null]>;

type Marker = {
  from: string | null;
  rows: number;
  decidedAt: number;
  /** The legacy id the snapshot describes. */
  source?: string;
  legacy?: LegacySnapshot;
  syncedAt?: number;
};

type LegacyRow = {
  key: string;
  valueJson: string;
  createdAt: number;
  expiresAt: number | null;
};

/**
 * Carries one bounded namespace over from a legacy plugin id, atomically:
 * - first open, while the new namespace is empty: copies the live legacy rows,
 *   keeping their creation time and remaining TTL;
 * - later opens: legacy keys written since the last sync (a rollback to the old
 *   id ran in between) win over the new namespace; legacy keys deleted since are
 *   deleted. Keys the legacy id did not touch keep the new namespace's value, so a
 *   record decided under the new id is never made pending again by stale rows.
 * Legacy rows are never modified. Retained stores are not copied. Count, copy and
 * marker share one write transaction; a failure throws and the store must not open.
 */
export function copyLegacyPluginStateNamespace(params: CopyParams): void {
  const { pluginId, options } = params;
  const legacyPluginIds = (params.legacyPluginIds ?? []).filter(
    (id) => id !== pluginId && !id.startsWith("core:"),
  );
  if (legacyPluginIds.length === 0 || options.retention === "retained") {
    return;
  }
  const namespace = options.namespace;
  if (namespace === LEGACY_PLUGIN_ID_COPY_NAMESPACE) {
    return;
  }
  const processKey = `${pluginId}\0${namespace}`;
  if (copiedThisProcess.has(processKey)) {
    return;
  }
  const env = params.env ?? options.env;
  const prepared = prepareKeyedStoreOptions(pluginId, { ...options, ...(env ? { env } : {}) });
  try {
    invalidatePluginStateMutation({ pluginId, namespace, ...(env ? { env } : {}) });
    invalidatePluginStateMutation({
      pluginId,
      namespace: LEGACY_PLUGIN_ID_COPY_NAMESPACE,
      ...(env ? { env } : {}),
    });
    const outcome = runWriteTransaction(
      "register",
      (store) =>
        syncNamespace(store, {
          pluginId,
          namespace,
          legacyPluginIds,
          maxEntries: prepared.maxEntries,
          overflowPolicy: prepared.overflowPolicy,
        }),
      env ? { env } : {},
    );
    if (outcome.kind === "copied" && outcome.rows > 0) {
      log.info(
        `legacy plugin state copied plugin=${pluginId} namespace=${namespace} from=${outcome.from} rows=${outcome.rows}`,
      );
    } else if (outcome.kind === "resynced") {
      log.info(
        `legacy plugin state resynced after rollback plugin=${pluginId} namespace=${namespace} from=${outcome.from} updated=${outcome.updated} deleted=${outcome.deleted}`,
      );
    }
  } catch (error) {
    const message = `legacy plugin state copy failed plugin=${pluginId} namespace=${namespace}: ${
      error instanceof Error ? error.message : String(error)
    }`;
    log.error(message);
    // Opening the empty new namespace would let the plugin write past the legacy
    // rows and the copy would never run again; refuse the open instead.
    throw new Error(message, { cause: error });
  }
  copiedThisProcess.add(processKey);
}

type SyncOutcome =
  | { kind: "copied"; from: string | null; rows: number }
  | { kind: "resynced"; from: string; updated: number; deleted: number }
  | { kind: "unchanged" };

function syncNamespace(
  store: PluginStateDatabase,
  params: {
    pluginId: string;
    namespace: string;
    legacyPluginIds: readonly string[];
    maxEntries: number | undefined;
    overflowPolicy: PluginStateOverflowPolicy;
  },
): SyncOutcome {
  const { pluginId, namespace } = params;
  const now = Date.now();
  const markerRow = selectPluginStateEntry(store.db, {
    pluginId,
    namespace: LEGACY_PLUGIN_ID_COPY_NAMESPACE,
    key: namespace,
    now,
  });
  const marker = markerRow
    ? (parseStoredJson(markerRow.value_json, "lookup", store.path) as Marker)
    : undefined;
  const write = (key: string, row: LegacyRow) =>
    registerPluginStateEntry(store, {
      pluginId,
      namespace,
      key,
      valueJson: row.valueJson,
      maxEntries: params.maxEntries,
      overflowPolicy: params.overflowPolicy,
      createdAtMs: row.createdAt,
      ...(row.expiresAt === null ? {} : { ttlMs: Math.max(1, row.expiresAt - now) }),
    });

  if (!marker) {
    // Decide once: a namespace that already has rows is never filled from the legacy id.
    let from: string | null = null;
    let rows: LegacyRow[] = [];
    if (countLivePluginStateNamespaceEntries(store.db, { pluginId, namespace, now }) === 0) {
      for (const legacyPluginId of params.legacyPluginIds) {
        rows = readLegacyRows(store, legacyPluginId, namespace, now);
        if (rows.length > 0) {
          from = legacyPluginId;
          break;
        }
      }
      for (const row of rows) {
        write(row.key, row);
      }
    }
    const source = from ?? params.legacyPluginIds[0]!;
    const snapshotRows = from ? rows : readLegacyRows(store, source, namespace, now);
    writeMarker(store, pluginId, namespace, {
      from,
      rows: from ? rows.length : 0,
      decidedAt: now,
      source,
      legacy: snapshotOf(snapshotRows),
      syncedAt: now,
    });
    return { kind: "copied", from, rows: from ? rows.length : 0 };
  }

  const source =
    marker.source && params.legacyPluginIds.includes(marker.source)
      ? marker.source
      : params.legacyPluginIds[0]!;
  const current = readLegacyRows(store, source, namespace, now);
  if (!marker.legacy) {
    // A marker without a snapshot cannot tell rollback writes apart; record one and change nothing.
    writeMarker(store, pluginId, namespace, {
      ...marker,
      source,
      legacy: snapshotOf(current),
      syncedAt: now,
    });
    return { kind: "unchanged" };
  }
  const previous = marker.legacy;
  let updated = 0;
  let deleted = 0;
  const seen = new Set<string>();
  for (const row of current) {
    seen.add(row.key);
    const before = previous[row.key];
    if (before && before[0] === digest(row.valueJson) && before[1] === row.expiresAt) {
      continue;
    }
    // Written under the legacy id after the last sync: the rollback's decision is newest.
    write(row.key, row);
    updated += 1;
  }
  let expiredFromSnapshot = false;
  for (const [key, [, expiresAt]] of Object.entries(previous)) {
    if (seen.has(key)) {
      continue;
    }
    if (expiresAt !== null && expiresAt <= now) {
      // Expired, not deleted: the new namespace keeps whatever it holds now.
      expiredFromSnapshot = true;
      continue;
    }
    // Consumed or deleted under the legacy id after the last sync.
    deleted += deletePluginStateEntry(store.db, { pluginId, namespace, key });
    expiredFromSnapshot = true;
  }
  if (updated === 0 && deleted === 0 && !expiredFromSnapshot) {
    return { kind: "unchanged" };
  }
  writeMarker(store, pluginId, namespace, {
    ...marker,
    source,
    legacy: snapshotOf(current),
    syncedAt: now,
  });
  return updated === 0 && deleted === 0
    ? { kind: "unchanged" }
    : { kind: "resynced", from: source, updated, deleted };
}

function readLegacyRows(
  store: PluginStateDatabase,
  legacyPluginId: string,
  namespace: string,
  now: number,
): LegacyRow[] {
  return [...iteratePluginStateEntries(store.db, { pluginId: legacyPluginId, namespace, now })].map(
    (row) => ({
      key: row.entry_key,
      valueJson: row.value_json,
      createdAt: coerceRequiredSqliteNumber(row.created_at),
      expiresAt: normalizeSqliteNumber(row.expires_at) ?? null,
    }),
  );
}

function digest(valueJson: string): string {
  return createHash("sha256").update(valueJson).digest("base64url").slice(0, 22);
}

function snapshotOf(rows: readonly LegacyRow[]): LegacySnapshot {
  const snapshot: LegacySnapshot = {};
  for (const row of rows) {
    snapshot[row.key] = [digest(row.valueJson), row.expiresAt];
  }
  return snapshot;
}

function writeMarker(
  store: PluginStateDatabase,
  pluginId: string,
  namespace: string,
  marker: Marker,
): void {
  registerPluginStateEntry(store, {
    pluginId,
    namespace: LEGACY_PLUGIN_ID_COPY_NAMESPACE,
    key: namespace,
    valueJson: JSON.stringify(marker),
    maxEntries: 1_000,
    overflowPolicy: "reject-new",
  });
}

export function resetLegacyPluginStateCopyForTests(): void {
  copiedThisProcess.clear();
}
