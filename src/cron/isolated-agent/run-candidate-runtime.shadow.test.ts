import { describe, expect, it } from "vitest";
import { SHADOW_CLI_REFUSAL } from "../../agents/shadow-hook-tool-policy.js";
import { assertShadowRunNotCli } from "./run-prompt-executor.js";

describe("Fi shadow runs never select a CLI backend", () => {
  it.each(["hook:fi-shadow:abc", "agent:cellect-fi-user:hook:fi-shadow:abc"])(
    "refuses a CLI execution for %s",
    (key) => {
      expect(() => assertShadowRunNotCli([key], true)).toThrow(SHADOW_CLI_REFUSAL);
      expect(() => assertShadowRunNotCli([key], false)).not.toThrow();
    },
  );

  it("matches on the agent session key too", () => {
    expect(() => assertShadowRunNotCli(["opaque", "hook:fi-shadow:abc"], true)).toThrow(
      SHADOW_CLI_REFUSAL,
    );
  });

  it("leaves non-shadow runs alone", () => {
    expect(() =>
      assertShadowRunNotCli(["agent:main:hook:fi-mail:abc"], true),
    ).not.toThrow();
    expect(() => assertShadowRunNotCli(["cron:x", undefined], true)).not.toThrow();
  });
});
