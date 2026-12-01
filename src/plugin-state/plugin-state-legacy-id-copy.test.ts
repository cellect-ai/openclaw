import { afterEach, describe, expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  copyLegacyPluginStateNamespace,
  resetLegacyPluginStateCopyForTests,
} from "./plugin-state-legacy-id-copy.js";
import {
  createPluginStateKeyedStore,
  resetPluginStateStoreForTests,
  type OpenKeyedStoreOptions,
} from "./plugin-state-store.js";

// The options the renamed plugin opens its admin-action owner with.
const ADMIN_ACTIONS: OpenKeyedStoreOptions = {
  namespace: "admin-actions",
  maxEntries: 1_000,
  defaultTtlMs: 7 * 24 * 60 * 60 * 1000,
  overflowPolicy: "reject-new",
};

type Action = { id: string; status: "pending" | "approved"; decidedBy?: string };

const open = (pluginId: string, options: OpenKeyedStoreOptions = ADMIN_ACTIONS) =>
  createPluginStateKeyedStore<Action>(pluginId, options);
const copy = (options: OpenKeyedStoreOptions = ADMIN_ACTIONS) =>
  copyLegacyPluginStateNamespace({ pluginId: "cellect", legacyPluginIds: ["fi-user"], options });

describe("legacy plugin id state copy", () => {
  afterEach(() => {
    resetLegacyPluginStateCopyForTests();
    resetPluginStateStoreForTests();
  });

  it("decides under the new id a pending admin action created under the old id", async () => {
    await withOpenClawTestState({ label: "legacy-plugin-id-copy" }, async () => {
      const legacy = open("fi-user");
      await legacy.register("ABC123", { id: "ABC123", status: "pending" });
      const [legacyEntry] = await legacy.entries();

      expect(await open("cellect").lookup("ABC123")).toBeUndefined();
      copy();
      const renamed = open("cellect");
      expect(await renamed.lookup("ABC123")).toEqual({ id: "ABC123", status: "pending" });
      const [copied] = await renamed.entries();
      expect(copied?.createdAt).toBe(legacyEntry?.createdAt);
      expect(copied?.expiresAt).toBeGreaterThan(Date.now());
      expect(copied?.expiresAt).toBeLessThanOrEqual(legacyEntry!.expiresAt!);

      await renamed.register("ABC123", { id: "ABC123", status: "approved", decidedBy: "U1" });
      expect(await renamed.lookup("ABC123")).toMatchObject({ status: "approved" });
      // The old id keeps its rows untouched for rollback.
      expect(await legacy.lookup("ABC123")).toEqual({ id: "ABC123", status: "pending" });
    });
  });

  it("copies once: a decided and removed record is not refilled from the old id", async () => {
    await withOpenClawTestState({ label: "legacy-plugin-id-copy-once" }, async () => {
      await open("fi-user").register("ABC123", { id: "ABC123", status: "pending" });
      copy();
      await open("cellect").delete("ABC123");

      resetLegacyPluginStateCopyForTests(); // a later process start
      copy();
      expect(await open("cellect").lookup("ABC123")).toBeUndefined();
    });
  });

  it("never overwrites a namespace the new id already holds", async () => {
    await withOpenClawTestState({ label: "legacy-plugin-id-copy-nonempty" }, async () => {
      await open("fi-user").register("OLD111", { id: "OLD111", status: "pending" });
      await open("cellect").register("NEW222", { id: "NEW222", status: "pending" });
      copy();
      const renamed = open("cellect");
      expect(await renamed.lookup("OLD111")).toBeUndefined();
      expect(await renamed.lookup("NEW222")).toMatchObject({ status: "pending" });
    });
  });

  it("does nothing for a plugin without legacy ids", async () => {
    await withOpenClawTestState({ label: "legacy-plugin-id-copy-none" }, async () => {
      await open("fi-user").register("ABC123", { id: "ABC123", status: "pending" });
      copyLegacyPluginStateNamespace({
        pluginId: "cellect",
        legacyPluginIds: undefined,
        options: ADMIN_ACTIONS,
      });
      expect(await open("cellect").lookup("ABC123")).toBeUndefined();
    });
  });
});
