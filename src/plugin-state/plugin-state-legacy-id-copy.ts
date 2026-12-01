// A plugin renamed with manifest `legacyPluginIds` keeps its bounded keyed state:
// plugin state rows are keyed by (plugin id, namespace, key), so without this the
// renamed plugin would open empty namespaces. Remove with the rename's compat window.

import { createSubsystemLogger } from "../logging/subsystem.js";
import { importPluginStateEntriesForDoctor } from "./plugin-state-store.migration.js";
import {
  pluginStateCount,
  pluginStateEntries,
  pluginStateLookup,
  pluginStateRegister,
} from "./plugin-state-store.sqlite.js";
import type { OpenAsyncKeyedStoreOptions } from "./plugin-state-store.types.js";

/** Marker rows live beside the plugin's own namespaces and never expire. */
export const LEGACY_PLUGIN_ID_COPY_NAMESPACE = "legacy-plugin-id-copies";

const log = createSubsystemLogger("plugin-state/legacy-id-copy");
const copiedThisProcess = new Set<string>();

/**
 * Copies one bounded namespace from the first legacy id that holds live rows to
 * `pluginId`, once: only while the new namespace is empty and no earlier copy of
 * that namespace is recorded. Rows keep their creation time and remaining TTL.
 * Legacy rows are never modified or deleted. Retained stores are not copied.
 */
export function copyLegacyPluginStateNamespace(params: CopyParams): void {
  try {
    copyOnce(params);
  } catch (error) {
    // The store still opens; the next open of this namespace retries the copy.
    log.warn(
      `legacy plugin state copy failed plugin=${params.pluginId} namespace=${params.options.namespace}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

type CopyParams = {
  pluginId: string;
  legacyPluginIds: readonly string[] | undefined;
  options: OpenAsyncKeyedStoreOptions;
  env?: NodeJS.ProcessEnv;
};

function copyOnce(params: CopyParams): void {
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
  const env = params.env ? { env: params.env } : {};
  const marker = { pluginId, namespace: LEGACY_PLUGIN_ID_COPY_NAMESPACE, key: namespace, ...env };
  if (pluginStateLookup(marker) !== undefined) {
    copiedThisProcess.add(processKey);
    return;
  }
  // Decide once: a namespace that already has rows, or that a copy filled, is never
  // refilled from legacy rows later (a decided record must not come back pending).
  let copied: { from: string; rows: number } | undefined;
  if (pluginStateCount({ pluginId, namespace, ...env }) === 0) {
    for (const legacyPluginId of legacyPluginIds) {
      const now = Date.now();
      const entries = pluginStateEntries({ pluginId: legacyPluginId, namespace, ...env })
        .filter((entry) => entry.expiresAt === undefined || entry.expiresAt > now)
        .map((entry) => ({
          key: entry.key,
          value: entry.value,
          createdAt: entry.createdAt,
          ...(entry.expiresAt === undefined ? {} : { ttlMs: entry.expiresAt - now }),
        }));
      if (entries.length > 0) {
        importPluginStateEntriesForDoctor(pluginId, { ...options, ...env }, entries);
        copied = { from: legacyPluginId, rows: entries.length };
        break;
      }
    }
  }
  pluginStateRegister({
    ...marker,
    valueJson: JSON.stringify({ ...(copied ?? { from: null, rows: 0 }), decidedAt: Date.now() }),
    maxEntries: 1_000,
    overflowPolicy: "reject-new",
  });
  copiedThisProcess.add(processKey);
}

export function resetLegacyPluginStateCopyForTests(): void {
  copiedThisProcess.clear();
}
