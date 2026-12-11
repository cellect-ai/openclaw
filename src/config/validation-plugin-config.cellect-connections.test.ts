// The requester mail plugin moves from a host path into the image as
// cellect-connections. These assertions use the shipped manifest, so a renamed
// id or a dropped legacy id fails here. Note: config validation and this
// normalizer map the legacy id, but plugins.allow activation does not (a built
// CLI reports the bundled copy "not in allowlist" under the legacy key alone),
// so infra's cutover moves the allow entry and settings to the new id.
import path from "node:path";
import { assert, describe, expect, it } from "vitest";
import { normalizePluginsConfigWithResolver } from "../plugins/config-policy.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import { loadPluginManifest } from "../plugins/manifest.js";
import { createPluginManifestIdNormalizer } from "../plugins/plugin-manifest-id-normalizer.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { validateConfigObjectRawWithPlugins } from "./validation.js";

const rootDir = path.resolve(import.meta.dirname, "../../extensions/cellect-connections");
const loaded = loadPluginManifest(rootDir, false);
assert(loaded.ok, "cellect-connections manifest must load");
const manifest = loaded.manifest;

const manifestRegistry: PluginManifestRegistry = {
  plugins: [
    createPluginManifestRecordFixture({
      id: manifest.id,
      legacyPluginIds: manifest.legacyPluginIds,
      configSchema: manifest.configSchema,
      origin: "bundled",
      rootDir,
    }),
  ],
  diagnostics: [],
};

const settings = {
  agents: ["cellect-fi-admin"],
  requesters: { U0SYNTHETIC1: "person@example.test" },
};

function validate(entryId: string, config: Record<string, unknown>) {
  return validateConfigObjectRawWithPlugins(
    {
      plugins: {
        allow: [entryId],
        slots: { memory: "none" },
        entries: { [entryId]: { enabled: true, config } },
      },
    },
    { pluginMetadataSnapshot: { manifestRegistry } },
  );
}

describe("cellect-connections keeps the pre-move plugin id", () => {
  it("ships under its new id with the infra id as legacy", () => {
    expect(manifest.id).toBe("cellect-connections");
    expect(manifest.legacyPluginIds).toEqual(["cellect-requester-google"]);
  });

  it.each(["cellect-connections", "cellect-requester-google"])(
    "accepts the reviewed settings under %s without warnings",
    (entryId) => {
      const result = validate(entryId, settings);
      assert(result.ok);
      expect(result.warnings).toEqual([]);
      expect(result.config.plugins?.entries?.[entryId]?.config).toEqual(settings);
    },
  );

  it.each(["cellect-connections", "cellect-requester-google"])(
    "applies the plugin's schema under %s",
    (entryId) => {
      const result = validate(entryId, { ...settings, unreviewed: true });
      expect(result.ok).toBe(false);
    },
  );

  it("normalizes the legacy allow and entry onto the bundled plugin", () => {
    const normalized = normalizePluginsConfigWithResolver(
      {
        allow: ["cellect-requester-google"],
        entries: { "cellect-requester-google": { enabled: true, config: settings } },
      },
      createPluginManifestIdNormalizer(manifestRegistry),
    );
    expect(normalized.allow).toEqual(["cellect-connections"]);
    expect(normalized.entries["cellect-connections"]).toMatchObject({
      enabled: true,
      config: settings,
    });
    expect(normalized.entries["cellect-requester-google"]).toBeUndefined();
  });
});

describe("while a gateway still loads the pre-move copy from a host path", () => {
  const withHostCopy: PluginManifestRegistry = {
    plugins: [
      ...manifestRegistry.plugins,
      createPluginManifestRecordFixture({
        id: "cellect-requester-google",
        configSchema: manifest.configSchema,
        origin: "config",
        rootDir: "/home/node/.openclaw/plugin-sources/cellect-requester-google-m365-000000000000",
      }),
    ],
    diagnostics: [],
  };

  it("keeps the legacy settings on the host copy and leaves the bundled plugin unconfigured", () => {
    const normalized = normalizePluginsConfigWithResolver(
      {
        allow: ["cellect-requester-google"],
        entries: { "cellect-requester-google": { enabled: true, config: settings } },
      },
      createPluginManifestIdNormalizer(withHostCopy),
    );
    expect(normalized.allow).toEqual(["cellect-requester-google"]);
    expect(normalized.entries["cellect-requester-google"]).toMatchObject({ config: settings });
    expect(normalized.entries["cellect-connections"]).toBeUndefined();
  });
});
