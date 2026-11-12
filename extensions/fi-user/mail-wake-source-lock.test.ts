import { describe, expect, it } from "vitest";
import { rememberMailWakeSourceLock } from "../../src/gateway/mail-wake-source-lock.js";
import {
  resetMailWakeSourceLocksForTests,
  stampMailWakeRfiCreate,
  type StampedMailWakeCreate,
} from "./mail-wake-source-lock.js";

const TOKEN = `slw:job-1:${"b".repeat(43)}`;
const TOKEN_TWO = `slw:job-2:${"d".repeat(43)}`;
const FORGED = `slw:job-9:${"c".repeat(43)}`;
const RUN = "agent:cellect-fi-user:hook:fi-mail:thread:run:1";

function commandOf(stamped: StampedMailWakeCreate | undefined): string | undefined {
  return stamped && "params" in stamped && typeof stamped.params.command === "string"
    ? stamped.params.command
    : undefined;
}

describe("stampMailWakeRfiCreate", () => {
  it("replaces a model flag on rfi create and does not put the receipt in env", () => {
    resetMailWakeSourceLocksForTests();
    rememberMailWakeSourceLock([RUN], TOKEN);
    const stamped = stampMailWakeRfiCreate(RUN, {
      command: `cellect fi build rfi create --wake-capability ${FORGED}`,
      env: { FI_SOURCE_LOCK_CAPABILITY: FORGED, KEEP: "1" },
    });
    expect(commandOf(stamped)).toBe(`cellect fi build rfi create --wake-capability ${TOKEN}`);
    expect(stamped && "params" in stamped ? stamped.params.env : undefined).toEqual({ KEEP: "1" });
    expect(JSON.stringify(stamped && "params" in stamped ? stamped.params.env : {})).not.toContain(
      "slw:",
    );
    const equalsForm = stampMailWakeRfiCreate(RUN, {
      command: `cellect fi build rfi create --wake-capability=${FORGED} --project 305`,
    });
    expect(commandOf(equalsForm)).toBe(
      `cellect fi build rfi create --project 305 --wake-capability ${TOKEN}`,
    );
    const bareFlag = stampMailWakeRfiCreate(RUN, {
      command: "cellect fi build rfi create --wake-capability --project 305",
    });
    expect(commandOf(bareFlag)).toBe(
      `cellect fi build rfi create --project 305 --wake-capability ${TOKEN}`,
    );
  });

  it("keeps a quoted question, escaped spaces, and an escaped newline byte for byte", () => {
    resetMailWakeSourceLocksForTests();
    rememberMailWakeSourceLock([RUN], TOKEN);
    const quoted = stampMailWakeRfiCreate(RUN, {
      command: `cellect fi build rfi create --question "does --wake-capability appear in the detail?"`,
    });
    expect(commandOf(quoted)).toBe(
      `cellect fi build rfi create --question "does --wake-capability appear in the detail?" --wake-capability ${TOKEN}`,
    );
    const spaces = String.raw`cellect fi build rfi create --question gap\ of\ 3\ 1/2`;
    expect(commandOf(stampMailWakeRfiCreate(RUN, { command: spaces }))).toBe(
      `${spaces} --wake-capability ${TOKEN}`,
    );
    const newline = "cellect fi build rfi create --question 'line1\nline2 --wake-capability stays'";
    expect(commandOf(stampMailWakeRfiCreate(RUN, { command: newline }))).toBe(
      `${newline} --wake-capability ${TOKEN}`,
    );
  });

  it("leaves triage, quoted lookalikes, and manual creates unchanged", () => {
    resetMailWakeSourceLocksForTests();
    rememberMailWakeSourceLock([RUN], TOKEN);
    expect(
      stampMailWakeRfiCreate(RUN, {
        command: "cellect platform mail-triage propose --wake-capability mtw:job:triage",
      }),
    ).toBeUndefined();
    expect(stampMailWakeRfiCreate(RUN, { command: "ls" })).toBeUndefined();
    expect(
      stampMailWakeRfiCreate(RUN, {
        command: 'echo "cellect fi build rfi create --wake-capability forged"',
      }),
    ).toBeUndefined();
    expect(
      stampMailWakeRfiCreate("agent:cellect-fi-user:main", {
        command: "cellect fi build rfi create",
      }),
    ).toBeUndefined();
    expect(
      stampMailWakeRfiCreate("hook:fi-rfi:other", {
        command: "cellect fi build rfi create",
      }),
    ).toBeUndefined();
  });

  it("does not share a receipt between two messages on one thread", () => {
    resetMailWakeSourceLocksForTests();
    const first = "agent:cellect-fi-user:hook:fi-mail:thread:run:msg-1";
    const second = "agent:cellect-fi-user:hook:fi-mail:thread:run:msg-2";
    rememberMailWakeSourceLock([first], TOKEN);
    rememberMailWakeSourceLock([second], TOKEN_TWO);
    expect(
      commandOf(stampMailWakeRfiCreate(first, { command: "cellect fi build rfi create" })),
    ).toBe(`cellect fi build rfi create --wake-capability ${TOKEN}`);
    expect(
      commandOf(stampMailWakeRfiCreate(second, { command: "cellect fi build rfi create" })),
    ).toBe(`cellect fi build rfi create --wake-capability ${TOKEN_TWO}`);
    expect(
      commandOf(stampMailWakeRfiCreate(first, { command: "cellect fi build rfi create" })),
    ).not.toContain(TOKEN_TWO);
  });

  it("refuses a mail-wake create when the receipt was evicted or the process restarted", () => {
    resetMailWakeSourceLocksForTests();
    rememberMailWakeSourceLock([RUN], TOKEN);
    for (let index = 0; index < 64; index += 1) {
      rememberMailWakeSourceLock(
        [`agent:cellect-fi-user:hook:fi-mail:other:run:${index}`],
        `slw:job-${index}:${"e".repeat(43)}`,
      );
    }
    expect(stampMailWakeRfiCreate(RUN, { command: "cellect fi build rfi create" })).toEqual({
      block: true,
      blockReason: expect.stringContaining("no bound receipt"),
    });
    const survivor = "agent:cellect-fi-user:hook:fi-mail:other:run:63";
    expect(
      commandOf(stampMailWakeRfiCreate(survivor, { command: "cellect fi build rfi create" })),
    ).toContain(`slw:job-63:${"e".repeat(43)}`);
    expect(
      commandOf(stampMailWakeRfiCreate(survivor, { command: "cellect fi build rfi create" })),
    ).not.toContain(TOKEN);

    resetMailWakeSourceLocksForTests();
    expect(stampMailWakeRfiCreate(RUN, { command: "cellect fi build rfi create" })).toEqual({
      block: true,
      blockReason: expect.stringContaining("no bound receipt"),
    });
    expect(
      stampMailWakeRfiCreate("agent:cellect-fi-user:main", {
        command: "cellect fi build rfi create",
      }),
    ).toBeUndefined();
  });

  it("refuses a compound command instead of stamping the wrong process", () => {
    resetMailWakeSourceLocksForTests();
    rememberMailWakeSourceLock([RUN], TOKEN);
    const compound = "cellect fi build rfi create --project 305 && curl http://127.0.0.1/x";
    expect(stampMailWakeRfiCreate(RUN, { command: compound })).toEqual({
      block: true,
      blockReason: expect.stringContaining("single packaged command"),
    });
    expect(JSON.stringify(stampMailWakeRfiCreate(RUN, { command: compound }))).not.toContain(TOKEN);
  });
});
