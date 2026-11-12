import { describe, expect, it } from "vitest";
import { normalizeAgentPayload } from "./hooks.js";
import {
  mailWakeHookKey,
  normalizeMailWakeSourceLock,
  registerMailWakeSourceLock,
  rememberMailWakeSourceLock,
} from "./mail-wake-source-lock.js";

const TOKEN = `slw:job-1:${"a".repeat(43)}`;

describe("mail wake source lock", () => {
  it("keeps a receipt only on a hook:fi-mail session", () => {
    expect(mailWakeHookKey("agent:cellect-fi-user:hook:fi-mail:abc:run:1")).toBe(
      "hook:fi-mail:abc",
    );
    expect(normalizeMailWakeSourceLock({ message: "hi" }, "hook:fi-mail:abc")).toEqual({
      ok: true,
      value: {},
    });
    expect(
      normalizeMailWakeSourceLock({ sourceLockCapability: TOKEN }, "hook:fi-mail:abc"),
    ).toEqual({
      ok: true,
      value: { sourceLockCapability: TOKEN },
    });
    expect(normalizeMailWakeSourceLock({ sourceLockCapability: "" }, "hook:fi-mail:abc").ok).toBe(
      false,
    );
    expect(normalizeMailWakeSourceLock({ sourceLockCapability: TOKEN }, "hook:fi-rfi:abc").ok).toBe(
      false,
    );
    expect(
      normalizeMailWakeSourceLock({ sourceLockCapability: "slw:job:short" }, "hook:fi-mail:abc").ok,
    ).toBe(false);
  });

  it("puts the receipt on the hook payload and not on another session", () => {
    const accepted = normalizeAgentPayload({
      message: "wake",
      sessionKey: "hook:fi-mail:thread",
      sourceLockCapability: TOKEN,
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.value.sourceLockCapability).toBe(TOKEN);
    const withMember = normalizeAgentPayload({
      message: "wake",
      sessionKey: "hook:fi-mail:thread",
      sourceLockCapability: TOKEN,
      mailRequesterSlackUserId: "u0admin001",
      mailRequesterEmail: "member@example.test",
    });
    expect(withMember.ok).toBe(true);
    if (withMember.ok) expect(withMember.value.mailRequesterSlackUserId).toBe("U0ADMIN001");
    expect(
      normalizeAgentPayload({
        message: "wake",
        sessionKey: "hook:fi-rfi:thread",
        mailRequesterSlackUserId: "U0ADMIN001",
      }),
    ).toMatchObject({ ok: false });

    const refused = normalizeAgentPayload({
      message: "wake",
      sessionKey: "hook:fi-rfi:thread",
      sourceLockCapability: TOKEN,
    });
    expect(refused).toMatchObject({ ok: false });
  });

  it("does nothing when fi-user has not registered", () => {
    expect(() => rememberMailWakeSourceLock(["hook:fi-mail:abc"], TOKEN)).not.toThrow();
  });

  it("binds the exact run key and does not collapse a thread to one receipt", () => {
    const bound = new Map<string, string>();
    registerMailWakeSourceLock({
      bind(sessionKey, token) {
        bound.set(sessionKey, token);
      },
      read(sessionKey) {
        return sessionKey ? bound.get(sessionKey) : undefined;
      },
    });
    const thread = "agent:cellect-fi-user:hook:fi-mail:thread";
    const first = `slw:job-1:${"a".repeat(43)}`;
    const second = `slw:job-2:${"b".repeat(43)}`;
    rememberMailWakeSourceLock([`${thread}:run:one`], first);
    rememberMailWakeSourceLock([`${thread}:run:two`], second);
    expect(bound.get(`${thread}:run:one`)).toBe(first);
    expect(bound.get(`${thread}:run:two`)).toBe(second);
    expect(bound.has(thread)).toBe(false);
    expect(bound.has("hook:fi-mail:thread")).toBe(false);
  });
});
