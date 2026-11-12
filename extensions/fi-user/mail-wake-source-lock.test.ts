import { beforeAll, describe, expect, it } from "vitest";
import { rememberMailWakeSourceLock } from "../../src/gateway/mail-wake-source-lock.js";
import { stampMailWakeRfiCreate } from "./mail-wake-source-lock.js";

const TOKEN = `slw:job-1:${"b".repeat(43)}`;
const FORGED = `slw:job-9:${"c".repeat(43)}`;

describe("stampMailWakeRfiCreate", () => {
  beforeAll(() => {
    rememberMailWakeSourceLock(["agent:cellect-fi-user:hook:fi-mail:thread"], TOKEN);
  });

  it("replaces a model flag on rfi create and does not put the receipt in env", () => {
    const stamped = stampMailWakeRfiCreate("agent:cellect-fi-user:hook:fi-mail:thread:run:1", {
      command: `cellect fi build rfi create --wake-capability ${FORGED}`,
      env: { FI_SOURCE_LOCK_CAPABILITY: FORGED, KEEP: "1" },
    });
    expect(stamped?.command).toBe(`cellect fi build rfi create --wake-capability ${TOKEN}`);
    expect(stamped?.env).toEqual({ KEEP: "1" });
    expect(JSON.stringify(stamped?.env)).not.toContain("slw:");
    const equalsForm = stampMailWakeRfiCreate("agent:cellect-fi-user:hook:fi-mail:thread:run:1", {
      command: `cellect fi build rfi create --wake-capability=${FORGED} --project 305`,
    });
    expect(equalsForm?.command).toBe(
      `cellect fi build rfi create --project 305 --wake-capability ${TOKEN}`,
    );
    const bareFlag = stampMailWakeRfiCreate("agent:cellect-fi-user:hook:fi-mail:thread:run:1", {
      command: "cellect fi build rfi create --wake-capability --project 305",
    });
    expect(bareFlag?.command).toBe(
      `cellect fi build rfi create --project 305 --wake-capability ${TOKEN}`,
    );
  });

  it("stamps a create that omitted the flag and does not invent an environment", () => {
    const stamped = stampMailWakeRfiCreate("agent:cellect-fi-user:hook:fi-mail:thread:run:1", {
      command: "cellect fi build rfi create --project 305",
    });
    expect(stamped?.command).toBe(
      `cellect fi build rfi create --project 305 --wake-capability ${TOKEN}`,
    );
    expect(stamped).not.toHaveProperty("env");
  });

  it("leaves triage and unrelated commands unchanged", () => {
    const session = "agent:cellect-fi-user:hook:fi-mail:thread";
    expect(
      stampMailWakeRfiCreate(session, {
        command: "cellect platform mail-triage propose --wake-capability mtw:job:triage",
      }),
    ).toBeUndefined();
    expect(stampMailWakeRfiCreate(session, { command: "ls" })).toBeUndefined();
    expect(
      stampMailWakeRfiCreate("hook:fi-rfi:other", {
        command: "cellect fi build rfi create",
      }),
    ).toBeUndefined();
  });
});
