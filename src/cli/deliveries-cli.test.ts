import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as settleModule from "../infra/outbound/delivery-queue-operator-settle.js";
import { defaultRuntime } from "../runtime.js";
import { parseSettleTargets, registerDeliveriesCli } from "./deliveries-cli.js";

vi.mock("../infra/gateway-lock.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/gateway-lock.js")>()),
  // Another process (the running Gateway) holds the state owner lock.
  readActiveGatewayLockIdentity: vi.fn(async () => ({ pid: 4242, ownerId: "owner", port: 18789 })),
}));

describe("parseSettleTargets", () => {
  it("merges --id values and ids-file lines with per-line event ids", () => {
    expect(
      parseSettleTargets({
        ids: ["a"],
        idsFileText: "# comment\n\nb,$ev1\r\nc\n",
      }),
    ).toEqual([{ id: "a" }, { id: "b", eventId: "$ev1" }, { id: "c" }]);
  });
  it("rejects --event-id unless exactly one --id and no ids file", () => {
    expect(parseSettleTargets({ ids: ["a"], eventId: "$e" })).toEqual([{ id: "a", eventId: "$e" }]);
    expect(() => parseSettleTargets({ ids: ["a", "b"], eventId: "$e" })).toThrow(/--event-id/);
    expect(() => parseSettleTargets({ ids: ["a"], idsFileText: "b,$x", eventId: "$e" })).toThrow(
      /--event-id/,
    );
    expect(() => parseSettleTargets({ idsFileText: "b", eventId: "$e" })).toThrow(/--event-id/);
  });
  it("rejects duplicates, malformed lines and empty input", () => {
    expect(() => parseSettleTargets({ ids: ["a", "a"] })).toThrow(/duplicate/);
    expect(() => parseSettleTargets({ idsFileText: "a,b,c" })).toThrow(/line 1/);
    expect(() => parseSettleTargets({})).toThrow(/--id/);
  });
});

describe("deliveries settle while the gateway owns the state", () => {
  let dir = "";
  const saved = { ...process.env };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-deliveries-cli-"));
    process.env.OPENCLAW_STATE_DIR = dir;
  });
  afterEach(async () => {
    process.env = { ...saved };
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses without settling anything", async () => {
    const settle = vi.spyOn(settleModule, "settleQueuedDeliveryByOperator");
    const errors: string[] = [];
    vi.spyOn(defaultRuntime, "error").mockImplementation((m) => void errors.push(String(m)));
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation((() => undefined) as never);
    const program = new Command();
    registerDeliveriesCli(program);
    await program.parseAsync(
      ["deliveries", "settle", "--id", "x", "--outcome", "unsent", "--reason", "r"],
      { from: "user" },
    );
    expect(settle).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join("\n")).toMatch(/offline|No local mutation/);
  });
});

describe("deliveries settle batch loop", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
    vi.doUnmock("../infra/gateway-lock.js");
  });

  it("stops after a partial result and reports the rest as not attempted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-deliveries-cli-batch-"));
    process.env.OPENCLAW_STATE_DIR = dir;
    try {
      const gateway = await import("../infra/gateway-lock.js");
      vi.spyOn(gateway, "readActiveGatewayLockIdentity").mockResolvedValue(null as never);
      const settle = vi
        .spyOn(settleModule, "settleQueuedDeliveryByOperator")
        .mockResolvedValue({ id: "a", outcome: "unsent", status: "partial", detail: "staged" });
      let json: unknown;
      vi.spyOn(defaultRuntime, "writeJson").mockImplementation(((v: unknown) => {
        json = v;
      }) as never);
      vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
      const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation((() => undefined) as never);
      const program = new Command();
      registerDeliveriesCli(program);
      await program.parseAsync(
        [
          "deliveries",
          "settle",
          "--id",
          "a",
          "--id",
          "b",
          "--outcome",
          "unsent",
          "--reason",
          "r",
          "--json",
        ],
        { from: "user" },
      );
      expect(settle).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(json).toMatchObject({
        results: [
          { id: "a", status: "partial" },
          { id: "b", status: "refused", detail: expect.stringContaining("not attempted") },
        ],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
