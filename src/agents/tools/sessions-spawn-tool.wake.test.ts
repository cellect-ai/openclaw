import "./sessions-spawn-tool.mocks.test-support.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { registerMailWakeSourceLock } from "../../infra/mail-wake-source-lock.js";
import { drainSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { MAIL_WAKE_CONTINUATION_REFUSAL } from "../mail-wake-tool-policy.js";
import { supportedSpawnModelChoice } from "../subagents/spawn/subagent-spawn.test-helpers.js";
import { WAKE_SUBAGENT_READ_TOOLS } from "../wake-turn-subagent-policy.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";

const { hoisted } = await import("./sessions-spawn-tool.mocks.test-support.js");

let createSessionsSpawnTool: typeof import("./sessions-spawn-tool.js").createSessionsSpawnTool;
type SpawnOptions = NonNullable<Parameters<typeof createSessionsSpawnTool>[0]>;

const agentId = "cellect-fi-admin";
const main = `agent:${agentId}:main`;
const mailHook = `agent:${agentId}:hook:fi-mail:thread`;
const hookEvent = {
  trigger: "event",
  inputProvenance: { kind: "internal_system", sourceTool: "hook" },
} as const;

function caller(sessionKey: string, requesterOrigin: Record<string, unknown>) {
  return { agentId, sessionKey, requesterOrigin } as Parameters<
    typeof withGatewayToolCallerIdentity
  >[0];
}

function readJson(result: unknown): Record<string, unknown> {
  const details = (result as { details?: unknown }).details;
  return (details ?? {}) as Record<string, unknown>;
}

describe("sessions_spawn from a wake turn", () => {
  beforeAll(async () => {
    ({ createSessionsSpawnTool } = await import("./sessions-spawn-tool.js"));
  });

  beforeEach(() => {
    setRuntimeConfigSnapshot({});
    hoisted.prepareModelChoiceMock.mockReset().mockImplementation(supportedSpawnModelChoice);
    hoisted.spawnSubagentDirectMock.mockReset().mockResolvedValue({
      status: "accepted",
      context: "isolated",
      childSessionKey: `agent:${agentId}:subagent:1`,
      runId: "run-subagent",
    });
  });

  afterEach(async () => {
    await drainSessionStateForTest();
    clearRuntimeConfigSnapshot();
  });

  const makeTool = (options: SpawnOptions = {}) =>
    createSessionsSpawnTool({
      agentSessionKey: main,
      requesterAgentIdOverride: agentId,
      workspaceDir: "/workspace",
      requesterRunId: "event-run",
      ...options,
    });

  it("opens the hook event's helper read-only with read tools only", async () => {
    const tool = makeTool({ ...hookEvent, inheritedToolDenylist: ["browser"] });
    await withGatewayToolCallerIdentity(
      caller(main, { sessionKey: main, messageProvider: "webchat" }),
      () => tool.execute("wake", { task: "read the hook history" }),
    );
    expect(hoisted.spawnSubagentDirectMock).toHaveBeenCalledOnce();
    const ctx = hoisted.spawnSubagentDirectMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(ctx.sessionPermissionPolicy).toEqual({ mode: "read-only", root: "/workspace" });
    expect(ctx.inheritedToolAllowlist).toEqual([...WAKE_SUBAGENT_READ_TOOLS]);
    expect(ctx.inheritedToolDenylist).toEqual(["browser"]);
  });

  it.each([
    [{ visible: true }, "visible=true"],
    [{ runtime: "acp" }, 'runtime="acp"'],
    [{ agentId: "cellect-fi-user" }, "another agent"],
    [{ model: "openai/gpt-x" }, "a model override"],
    [{ cwd: "/elsewhere" }, "another working directory"],
  ])("refuses %j from a wake turn", async (extra, named) => {
    const tool = makeTool(hookEvent);
    const result = await withGatewayToolCallerIdentity(
      caller(main, { sessionKey: main, messageProvider: "webchat" }),
      () => tool.execute("wake", { task: "act", ...extra }),
    );
    expect(readJson(result)).toMatchObject({ status: "forbidden" });
    expect(String(readJson(result).error)).toContain(named);
    expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
  });

  it("leaves a person's turn in the same session unchanged", async () => {
    const tool = makeTool({ inheritedToolAllowlist: ["exec", "read"] });
    await withGatewayToolCallerIdentity(
      caller(main, { sessionKey: main, messageProvider: "slack", senderId: "U12345678" }),
      () => tool.execute("person", { task: "act" }),
    );
    const ctx = hoisted.spawnSubagentDirectMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(ctx.sessionPermissionPolicy).toBeUndefined();
    expect(ctx.inheritedToolAllowlist).toEqual(["exec", "read"]);
  });

  it("refuses any helper while a mail wake holds source custody", async () => {
    const release = registerMailWakeSourceLock({
      runId: "mail-run",
      sessionKey: mailHook,
      capability: `slw:carrier:${"a".repeat(43)}`,
    });
    try {
      const tool = makeTool({ agentSessionKey: mailHook, requesterRunId: "mail-run" });
      const result = await withGatewayToolCallerIdentity(
        caller(mailHook, { sessionKey: mailHook }),
        () => tool.execute("mail", { task: "read" }),
      );
      expect(readJson(result)).toMatchObject({
        status: "forbidden",
        error: MAIL_WAKE_CONTINUATION_REFUSAL,
      });
      expect(hoisted.spawnSubagentDirectMock).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
});
