// The plugin's id and the id it was installed under before it moved into the
// OpenClaw fork. A gateway that still loads the pre-move host copy keeps its
// settings under the legacy key; infra's cutover moves them to the new key
// together with plugins.allow (allowlist activation does not map legacy ids).
// The tools read the new key first and the legacy key second.
export const PLUGIN_ID = "cellect-connections";
export const LEGACY_PLUGIN_ID = "cellect-requester-google";

export function pluginEntryConfig(runtime) {
  const entries = runtime?.plugins?.entries;
  return entries?.[PLUGIN_ID]?.config ?? entries?.[LEGACY_PLUGIN_ID]?.config;
}

// The Fi plugin's settings: the fork renames that plugin from "fi-user" to
// "cellect" (A3). Read the new key first and the old one second, so these tools
// work on a gateway before and after its openclaw.json is renamed (remove with A3-R).
export const FI_PLUGIN_ID = "cellect";
export const LEGACY_FI_PLUGIN_ID = "fi-user";

export function fiPluginConfig(runtime) {
  const entries = runtime?.plugins?.entries;
  return entries?.[FI_PLUGIN_ID]?.config ?? entries?.[LEGACY_FI_PLUGIN_ID]?.config;
}
