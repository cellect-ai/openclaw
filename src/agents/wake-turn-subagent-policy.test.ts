import { describe, expect, it } from "vitest";
import {
  resolveWakeSubagentPermissionPolicy,
  resolveWakeSubagentSpawnRefusal,
  resolveWakeSubagentToolAllowlist,
  resolveWakeTurnOwner,
  WAKE_SUBAGENT_READ_TOOLS,
} from "./wake-turn-subagent-policy.js";

const mailHook = "agent:cellect-fi-admin:hook:fi-mail:d3465948";
const main = "agent:cellect-fi-admin:main";
const hookEvent = {
  trigger: "event",
  inputProvenance: { kind: "internal_system", sourceTool: "hook" },
};

describe("wake turn owner", () => {
  it("names the wake's own session for a hook run with no person behind it", () => {
    expect(
      resolveWakeTurnOwner({
        caller: { sessionKey: mailHook, requesterOrigin: { sessionKey: mailHook } },
      }),
    ).toEqual({ ownerSessionKey: mailHook });
  });

  it("treats a hook's session event in the main session as a wake", () => {
    expect(
      resolveWakeTurnOwner({
        caller: {
          sessionKey: main,
          requesterOrigin: { sessionKey: main, messageProvider: "webchat" },
        },
        agentSessionKey: main,
        ...hookEvent,
      }),
    ).toEqual({ ownerSessionKey: main });
  });

  it("fails toward a wake when a hook turn carries no caller identity", () => {
    expect(resolveWakeTurnOwner({ caller: undefined, agentSessionKey: mailHook })).toEqual({
      ownerSessionKey: mailHook,
    });
    expect(resolveWakeTurnOwner({ caller: undefined, ...hookEvent })).toEqual({
      ownerSessionKey: "wake",
    });
  });

  it("leaves a person's turn alone, even in a hook session", () => {
    const person = {
      sessionKey: main,
      messageProvider: "slack",
      accountId: "default",
      senderId: "U12345678",
    };
    expect(
      resolveWakeTurnOwner({ caller: { sessionKey: mailHook, requesterOrigin: person } }),
    ).toBeUndefined();
    expect(
      resolveWakeTurnOwner({
        caller: { sessionKey: main, requesterOrigin: person },
        agentSessionKey: main,
        ...hookEvent,
      }),
    ).toBeUndefined();
    expect(
      resolveWakeTurnOwner({
        caller: {
          sessionKey: main,
          requesterOrigin: { sessionKey: main, operatorProfileId: "op" },
        },
        ...hookEvent,
      }),
    ).toBeUndefined();
  });

  it("leaves operator, scheduled, sub-agent and other system turns alone", () => {
    expect(
      resolveWakeTurnOwner({ caller: { sessionKey: mailHook, operatorAuthority: {} } }),
    ).toBeUndefined();
    expect(
      resolveWakeTurnOwner({ caller: { sessionKey: "agent:a:cron:job:run:1" }, trigger: "cron" }),
    ).toBeUndefined();
    expect(
      resolveWakeTurnOwner({
        caller: { sessionKey: "agent:a:subagent:1" },
        agentSessionKey: "agent:a:subagent:1",
      }),
    ).toBeUndefined();
    expect(
      resolveWakeTurnOwner({
        caller: { sessionKey: main },
        trigger: "event",
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      }),
    ).toBeUndefined();
    expect(resolveWakeTurnOwner({ caller: undefined, agentSessionKey: main })).toBeUndefined();
  });
});

describe("wake sub-agent limits", () => {
  const base = {
    runtime: "subagent" as const,
    visible: false,
    thread: false,
    worktree: false,
    requesterAgentId: "cellect-fi-admin",
  };

  it("allows a hidden helper of the same agent", () => {
    expect(resolveWakeSubagentSpawnRefusal(base)).toBeUndefined();
    expect(resolveWakeSubagentSpawnRefusal({ ...base, mode: "run" })).toBeUndefined();
    expect(
      resolveWakeSubagentSpawnRefusal({ ...base, cwd: "/workspace", root: "/workspace" }),
    ).toBeUndefined();
    expect(
      resolveWakeSubagentSpawnRefusal({ ...base, targetAgentId: "cellect-fi-admin" }),
    ).toBeUndefined();
  });

  it.each([
    [{ runtime: "acp" as const }, 'runtime="acp"'],
    [{ visible: true }, "visible=true"],
    [{ thread: true }, "thread=true"],
    [{ mode: "session" as const }, 'mode="session"'],
    [{ worktree: true }, "worktree=true"],
    [{ targetAgentId: "cellect-fi-user" }, "another agent"],
    [{ requesterAgentId: "", targetAgentId: "cellect-fi-admin" }, "another agent"],
    [{ model: "openai/gpt-x" }, "a model override"],
    [{ cwd: "/elsewhere", root: "/workspace" }, "another working directory"],
    [{ participantSelected: true }, "acting as another participant"],
  ])("refuses %j and says what to drop", (change, named) => {
    const refusal = resolveWakeSubagentSpawnRefusal({ ...base, ...change });
    expect(refusal).toContain(named);
    expect(refusal).toContain("not by a person");
  });

  it("offers only read tools, narrowed by the parent's allowlist", () => {
    const tools = resolveWakeSubagentToolAllowlist();
    expect(tools).toEqual([...WAKE_SUBAGENT_READ_TOOLS]);
    for (const writer of [
      "exec",
      "sandbox_exec",
      "process",
      "write",
      "edit",
      "apply_patch",
      "message",
      "sessions_send",
      "sessions_spawn",
      "subagents",
      "automations",
      "cron",
      "gateway",
      "browser",
      "web_fetch",
      "web_search",
    ]) {
      expect(tools).not.toContain(writer);
    }
    expect(resolveWakeSubagentToolAllowlist(["read", "exec", "Memory_Get"])).toEqual([
      "read",
      "memory_get",
    ]);
    expect(resolveWakeSubagentToolAllowlist(["exec"])).toEqual([]);
  });

  it("runs the helper read-only under the parent's root", () => {
    expect(
      resolveWakeSubagentPermissionPolicy({
        parent: { mode: "full", root: "/workspace" },
        workspaceDir: "/other",
      }),
    ).toEqual({ mode: "read-only", root: "/workspace" });
    expect(resolveWakeSubagentPermissionPolicy({ workspaceDir: "/workspace" })).toEqual({
      mode: "read-only",
      root: "/workspace",
    });
    expect(resolveWakeSubagentPermissionPolicy({})).toBeUndefined();
  });
});
