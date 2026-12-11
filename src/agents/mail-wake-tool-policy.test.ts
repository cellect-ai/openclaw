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
      }),
    ).toBeUndefined();
  });

  it.each([
    { action: "add" },
    { action: "next_check" },
    { action: "run" },
    { action: " record_result" },
    { action: "RECORD_RESULT" },
    {},
    undefined,
  ])("refuses other automations calls (%j) and says what is possible", (toolParams) => {
    expect(resolveMailWakeToolRefusal({ toolName: "automations", toolParams })).toBe(
      MAIL_WAKE_AUTOMATIONS_REFUSAL,
    );
  });

  it.each(["sessions_spawn", "sessions_create", "sessions_send", "subagents"])(
    "refuses %s: its work could outlive the custody run",
    (toolName) => {
      expect(resolveMailWakeToolRefusal({ toolName, toolParams: {} })).toBe(
        MAIL_WAKE_CONTINUATION_REFUSAL,
      );
    },
  );

  it("leaves other tools to their own policy", () => {
    expect(resolveMailWakeToolRefusal({ toolName: "read", toolParams: {} })).toBeUndefined();
  });
});
