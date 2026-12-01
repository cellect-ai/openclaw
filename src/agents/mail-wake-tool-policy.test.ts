import { describe, expect, it } from "vitest";
import {
  MAIL_WAKE_AUTOMATIONS_REFUSAL,
  MAIL_WAKE_CONTINUATION_REFUSAL,
  resolveMailWakeToolRefusal,
} from "./mail-wake-tool-policy.js";

describe("mail wake tool refusal", () => {
  it.each(["automations", "cron"])("lets %s record this run's result", (toolName) => {
    expect(
      resolveMailWakeToolRefusal({
        toolName,
        toolParams: { action: "record_result", outcome: "no_change" },
        readOnlySpawn: false,
      }),
    ).toBeUndefined();
  });

  it.each([{ action: "add" }, { action: "next_check" }, { action: "run" }, {}, undefined])(
    "refuses other automations calls (%j) and says what is possible",
    (toolParams) => {
      expect(
        resolveMailWakeToolRefusal({ toolName: "automations", toolParams, readOnlySpawn: true }),
      ).toBe(MAIL_WAKE_AUTOMATIONS_REFUSAL);
    },
  );

  it("allows only a read-only helper spawn", () => {
    expect(
      resolveMailWakeToolRefusal({
        toolName: "sessions_spawn",
        toolParams: {},
        readOnlySpawn: true,
      }),
    ).toBeUndefined();
    expect(
      resolveMailWakeToolRefusal({
        toolName: "sessions_spawn",
        toolParams: {},
        readOnlySpawn: false,
      }),
    ).toBe(MAIL_WAKE_CONTINUATION_REFUSAL);
  });

  it.each(["sessions_send", "subagents"])("refuses %s even for a wake", (toolName) => {
    expect(resolveMailWakeToolRefusal({ toolName, toolParams: {}, readOnlySpawn: true })).toBe(
      MAIL_WAKE_CONTINUATION_REFUSAL,
    );
  });

  it("leaves other tools to their own policy", () => {
    expect(
      resolveMailWakeToolRefusal({ toolName: "read", toolParams: {}, readOnlySpawn: false }),
    ).toBeUndefined();
  });
});
