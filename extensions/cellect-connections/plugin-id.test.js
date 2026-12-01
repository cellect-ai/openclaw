import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import plugin from "./index.js";
import { LEGACY_PLUGIN_ID, PLUGIN_ID, pluginEntryConfig } from "./plugin-id.js";

const manifest = JSON.parse(
  fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
);
const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));

test("manifest, registration and lookup name one plugin with its pre-move id as legacy", () => {
  assert.equal(PLUGIN_ID, "cellect-connections");
  assert.equal(LEGACY_PLUGIN_ID, "cellect-requester-google");
  assert.equal(manifest.id, PLUGIN_ID);
  assert.deepEqual(manifest.legacyPluginIds, [LEGACY_PLUGIN_ID]);
  assert.equal(plugin.id, PLUGIN_ID);
  assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
});

test("the move keeps every tool name", () => {
  assert.deepEqual(manifest.contracts.tools, [
    "requester_gmail",
    "requester_gdrive",
    "m365_mail",
    "cellect_mail",
    "m365_shadow_mail",
    "rfi_prepare_draft",
    "co_prepare_draft",
    "m365_review_read",
  ]);
  let names;
  plugin.register({
    registerTool(_factory, options) {
      names = options.names;
    },
  });
  assert.deepEqual([...names].sort(), [...manifest.contracts.tools].sort());
});

test("settings are read under the new id first, then the legacy id, and nowhere else", () => {
  const legacy = { agents: ["legacy"] };
  const current = { agents: ["current"] };
  assert.equal(
    pluginEntryConfig({ plugins: { entries: { [LEGACY_PLUGIN_ID]: { config: legacy } } } }),
    legacy,
  );
  assert.equal(
    pluginEntryConfig({ plugins: { entries: { [PLUGIN_ID]: { config: current } } } }),
    current,
  );
  assert.equal(
    pluginEntryConfig({
      plugins: {
        entries: {
          [PLUGIN_ID]: { config: current },
          [LEGACY_PLUGIN_ID]: { config: legacy },
        },
      },
    }),
    current,
  );
  // An entry the loader created without settings does not hide the reviewed legacy settings.
  assert.equal(
    pluginEntryConfig({
      plugins: {
        entries: {
          [PLUGIN_ID]: { enabled: true },
          [LEGACY_PLUGIN_ID]: { config: legacy },
        },
      },
    }),
    legacy,
  );
  assert.equal(
    pluginEntryConfig({ plugins: { entries: { "fi-user": { config: current } } } }),
    undefined,
  );
  assert.equal(pluginEntryConfig(undefined), undefined);
});

test("the factory admits the same requester under either config key", () => {
  let factory;
  plugin.register({
    registerTool(fn) {
      factory = fn;
    },
  });
  const settings = { agents: ["cellect-fi-admin"], requesters: {} };
  const ctx = (id) => ({
    agentId: "cellect-fi-admin",
    messageChannel: "slack",
    requesterSenderId: "U0SYNTHETIC1",
    sessionKey: "agent:cellect-fi-admin:slack:channel:c1:thread:1",
    config: { plugins: { entries: { [id]: { config: settings } } } },
  });
  for (const id of [PLUGIN_ID, LEGACY_PLUGIN_ID]) {
    assert.deepEqual(
      factory(ctx(id)).map((tool) => tool.name),
      ["requester_gmail", "requester_gdrive"],
    );
  }
  assert.equal(factory(ctx("fi-user")), null);
});
