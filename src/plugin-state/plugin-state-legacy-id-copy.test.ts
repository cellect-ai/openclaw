import { afterEach, describe, expect, it } from "vitest";
import { useState } from "./plugin-state-fixtures.test-support.js";
import {
  copyLegacyPluginStateNamespace,
  resetLegacyPluginStateCopyForTests,
} from "./plugin-state-legacy-id-copy.js";
import { createPluginStateKeyedStore, type OpenKeyedStoreOptions } from "./plugin-state-store.js";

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
  useState("legacy-plugin-id-copy");
  afterEach(() => {
    resetLegacyPluginStateCopyForTests();
  });

  it("decides under the new id a pending admin action created under the old id", async () => {
    const legacy = open("fi-user");
    await legacy.register("ABC123", { id: "ABC123", status: "pending" });
    const [legacyEntry] = await legacy.entries();

    expect(await open("cellect").lookup("ABC123")).toBeUndefined();
    copy();
    const renamed = open("cellect");
    expect(await renamed.lookup("ABC123")).toEqual({ id: "ABC123", status: "pending" });
    const [copied] = await renamed.entries();
    expect(copied?.createdAt).toBe(legacyEntry?.createdAt);
    // The remaining TTL is carried over; the write itself may add a few milliseconds.
    expect(Math.abs(copied!.expiresAt! - legacyEntry!.expiresAt!)).toBeLessThan(1_000);

    await renamed.register("ABC123", { id: "ABC123", status: "approved", decidedBy: "U1" });
    expect(await renamed.lookup("ABC123")).toMatchObject({ status: "approved" });
    // The old id keeps its rows untouched for rollback.
    expect(await legacy.lookup("ABC123")).toEqual({ id: "ABC123", status: "pending" });
  });

  it("copies once: a decided and removed record is not refilled from the old id", async () => {
    await open("fi-user").register("ABC123", { id: "ABC123", status: "pending" });
    copy();
    await open("cellect").delete("ABC123");

    resetLegacyPluginStateCopyForTests(); // a later process start
    copy();
    expect(await open("cellect").lookup("ABC123")).toBeUndefined();
  });

  it("never overwrites a namespace the new id already holds", async () => {
    await open("fi-user").register("OLD111", { id: "OLD111", status: "pending" });
    await open("cellect").register("NEW222", { id: "NEW222", status: "pending" });
    copy();
    const renamed = open("cellect");
    expect(await renamed.lookup("OLD111")).toBeUndefined();
    expect(await renamed.lookup("NEW222")).toMatchObject({ status: "pending" });
  });

  it("carries rollback decisions forward and keeps the new id's own decisions", async () => {
    const legacy = open("fi-user");
    for (const id of ["AAA111", "BBB222", "CCC333"]) {
      await legacy.register(id, { id, status: "pending" });
    }
    copy();
    // Decided under the new id before the rollback.
    await open("cellect").register("AAA111", { id: "AAA111", status: "approved", decidedBy: "U1" });

    // Rolled back: the old image decides and consumes under the old id.
    await legacy.register("BBB222", { id: "BBB222", status: "approved", decidedBy: "U2" });
    await legacy.delete("CCC333");
    await legacy.register("DDD444", { id: "DDD444", status: "pending" });

    resetLegacyPluginStateCopyForTests(); // rolled forward: a new process
    copy();
    const renamed = open("cellect");
    expect(await renamed.lookup("AAA111")).toMatchObject({ status: "approved", decidedBy: "U1" });
    expect(await renamed.lookup("BBB222")).toMatchObject({ status: "approved", decidedBy: "U2" });
    expect(await renamed.lookup("CCC333")).toBeUndefined();
    expect(await renamed.lookup("DDD444")).toEqual({ id: "DDD444", status: "pending" });

    // An untouched legacy namespace changes nothing on later opens.
    await renamed.delete("DDD444");
    resetLegacyPluginStateCopyForTests();
    copy();
    expect(await open("cellect").lookup("DDD444")).toBeUndefined();
    expect(await open("cellect").lookup("AAA111")).toMatchObject({ status: "approved" });
  });

  it("does not take an expired legacy key for a deletion made during a rollback", async () => {
    const legacy = open("fi-user");
    await legacy.register("EXP111", { id: "EXP111", status: "pending" }, { ttlMs: 50 });
    copy();
    // Decided under the new id with a fresh TTL, after which the legacy row expires.
    await open("cellect").register("EXP111", { id: "EXP111", status: "approved", decidedBy: "U1" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(await legacy.lookup("EXP111")).toBeUndefined();

    resetLegacyPluginStateCopyForTests();
    copy();
    expect(await open("cellect").lookup("EXP111")).toMatchObject({ status: "approved" });
    // The expired key leaves the snapshot, so later opens keep it too.
    resetLegacyPluginStateCopyForTests();
    copy();
    expect(await open("cellect").lookup("EXP111")).toMatchObject({ status: "approved" });
  });

  it("refuses the open and leaves no marker when the copy fails, then copies on retry", async () => {
    const legacyOptions = { ...ADMIN_ACTIONS, namespace: "small" };
    const renamedOptions = { ...legacyOptions, maxEntries: 2 };
    const legacy = open("fi-user", legacyOptions);
    for (const id of ["AAA111", "BBB222", "CCC333"]) {
      await legacy.register(id, { id, status: "pending" });
    }
    expect(() => copy(renamedOptions)).toThrow(/legacy plugin state copy failed/);
    // Nothing was committed: no partial copy and no marker.
    expect(await open("cellect", renamedOptions).entries()).toEqual([]);

    await legacy.delete("CCC333");
    copy(renamedOptions);
    const keys = (await open("cellect", renamedOptions).entries()).map((entry) => entry.key);
    expect(keys.toSorted()).toEqual(["AAA111", "BBB222"]);
  });

  it("does nothing for a plugin without legacy ids", async () => {
    await open("fi-user").register("ABC123", { id: "ABC123", status: "pending" });
    copyLegacyPluginStateNamespace({
      pluginId: "cellect",
      legacyPluginIds: undefined,
      options: ADMIN_ACTIONS,
    });
    expect(await open("cellect").lookup("ABC123")).toBeUndefined();
  });
});
