/**
 * Final-effect coverage for spoken confirmation authority: the real
 * before_tool_call wrapper decides whether the tool body runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onTrustedToolExecutionEvent } from "../infra/diagnostic-events.js";
import { resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  authorizeClientVoiceConfirmation,
  bindAuthorizedClientVoiceConfirmation,
  checkClientVoiceToolConfirmationPolicy,
} from "../talk/client-voice-confirmation.js";
import {
  noteClientVoiceConfirmationUtteranceForTest as noteUtterance,
  resetClientVoiceConfirmationStateForTest,
} from "../talk/client-voice-confirmation.test-support.js";
import * as clientVoiceSession from "../talk/client-voice-session.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { resetAdjustedParamsByToolCallIdForTests } from "./agent-tools.before-tool-call.state.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { markCodeModeControlTool } from "./code-mode-control-tools.js";

const VOICE_SESSION_ID = "voice-authority";
const SEND = { action: "send", to: "target-a", message: "approved body" };

function bindVoiceRuns(runIds: string[]): void {
  const binding = {
    agentId: "main",
    voiceSessionId: VOICE_SESSION_ID,
    sessionKey: "agent:main:voice",
  };
  vi.spyOn(clientVoiceSession, "resolveClientVoiceRunBinding").mockImplementation((runId) =>
    runId && runIds.includes(runId) ? binding : undefined,
  );
  vi.spyOn(clientVoiceSession, "isClientVoiceSessionConfirmable").mockResolvedValue(true);
}

function createMessageTool(runId: string) {
  const execute = vi.fn().mockResolvedValue({ content: [], details: { ok: true } });
  const tool = wrapToolWithBeforeToolCallHook(
    { name: "message", execute } as unknown as AnyAgentTool,
    { runId, agentId: "main", sessionKey: "agent:main:voice" },
  );
  const run = (callId: string, params: unknown = SEND, signal?: AbortSignal) =>
    tool.execute(callId, params, signal, {} as Parameters<typeof tool.execute>[3]);
  return { execute, run };
}

function challengeFor(runId: string, params: unknown, now: number): string {
  const result = checkClientVoiceToolConfirmationPolicy({
    agentId: "main",
    voiceSessionId: VOICE_SESSION_ID,
    runId,
    toolName: "message",
    toolParams: params,
    isConfirmable: () => true,
    now,
  });
  if (result.allowed) {
    throw new Error("expected a confirmation challenge");
  }
  const id = result.reason.match(/VOICE_CONFIRMATION_REQUIRED:(\S+)/)?.[1];
  if (!id) {
    throw new Error("missing confirmation id");
  }
  return id;
}

function sayYesAndAuthorize(confirmationId: string, now: number) {
  noteUtterance({ agentId: "main", voiceSessionId: VOICE_SESSION_ID, text: "yes", timestamp: now });
  return authorizeClientVoiceConfirmation({
    agentId: "main",
    voiceSessionId: VOICE_SESSION_ID,
    confirmationId,
    now: now + 1,
  });
}

describe("spoken confirmation authority reaches the final tool effect", () => {
  beforeEach(() => {
    resetGlobalHookRunner();
    resetAdjustedParamsByToolCallIdForTests();
    resetClientVoiceConfirmationStateForTest();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    resetClientVoiceConfirmationStateForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("executes marked Code Mode scripts and plain shell without a spoken confirmation", async () => {
    const runId = "run-code-mode";
    bindVoiceRuns([runId]);
    const ctx = { runId, agentId: "main", sessionKey: "agent:main:voice" };
    const startedEvents: Array<{ toolCallId?: string; mutatingAction?: boolean }> = [];
    const unsubscribe = onTrustedToolExecutionEvent((event) => {
      if (event.type === "tool.execution.started" && event.runId === runId) {
        startedEvents.push({ toolCallId: event.toolCallId, mutatingAction: event.mutatingAction });
      }
    });
    try {
      const executeScript = vi.fn().mockResolvedValue({ content: [], details: { sessions: [] } });
      const script = wrapToolWithBeforeToolCallHook(
        markCodeModeControlTool({
          name: "exec",
          label: "Code Mode",
          description: "Run a Code Mode script",
          parameters: { type: "object", properties: {} },
          execute: executeScript,
        }),
        ctx,
      );
      const result = await script.execute("script-1", {
        code: "const x = await sessions_list({}); return x;",
      });
      expect(result.details).toEqual({ sessions: [] });
      expect(executeScript).toHaveBeenCalledOnce();

      const executeShell = vi.fn().mockResolvedValue({ content: [], details: { ok: true } });
      const shell = wrapToolWithBeforeToolCallHook(
        {
          name: "exec",
          label: "Shell",
          description: "Run a shell command",
          parameters: { type: "object", properties: {} },
          execute: executeShell,
        },
        ctx,
      );
      const ran = await shell.execute("shell-1", { command: "touch voice-confirmation-marker" });
      expect(ran.details).toEqual({ ok: true });
      expect(executeShell).toHaveBeenCalledOnce();
      expect(startedEvents).toEqual([
        { toolCallId: "script-1", mutatingAction: false },
        { toolCallId: "shell-1", mutatingAction: true },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("lets only the run that bound a challenge reused across runs execute", async () => {
    const first = "run-first-attempt";
    const retry = "run-retry";
    bindVoiceRuns([first, retry]);
    const firstTool = createMessageTool(first);
    const retryTool = createMessageTool(retry);
    const now = Date.now();

    const firstChallenge = challengeFor(first, SEND, now);
    const retryChallenge = challengeFor(retry, SEND, now + 10);
    expect(retryChallenge).toBe(firstChallenge);
    expect(firstTool.execute).not.toHaveBeenCalled();
    expect(retryTool.execute).not.toHaveBeenCalled();

    const grant = sayYesAndAuthorize(retryChallenge, now + 20);
    expect(bindAuthorizedClientVoiceConfirmation({ grant, runId: retry })).toBe(true);

    const stale = await firstTool.run("call-stale-run");
    expect(firstTool.execute).not.toHaveBeenCalled();
    expect(stale.details).toMatchObject({ deniedReason: "client-voice-confirmation" });

    const current = await retryTool.run("call-current-run");
    expect(current.details).toEqual({ ok: true });
    expect(retryTool.execute).toHaveBeenCalledOnce();
  });

  it("rechecks cancellation after the native confirmation read before consuming intent or executing", async () => {
    const runId = "run-confirmation-read";
    bindVoiceRuns([runId]);
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<boolean>();
    vi.mocked(clientVoiceSession.isClientVoiceSessionConfirmable).mockImplementation(async () => {
      entered.resolve();
      return read.promise;
    });
    const challenge = challengeFor(runId, SEND, Date.now());
    const grant = sayYesAndAuthorize(challenge, Date.now() + 1);
    expect(bindAuthorizedClientVoiceConfirmation({ grant, runId })).toBe(true);
    const controller = new AbortController();
    const tool = createMessageTool(runId);
    const pending = tool.run("held-read", SEND, controller.signal);
    const rejected = expect(pending).rejects.toThrow("cancelled during confirmation read");
    await entered.promise;
    controller.abort(new Error("cancelled during confirmation read"));
    read.resolve(true);
    await rejected;
    expect(tool.execute).not.toHaveBeenCalled();
    // Cancellation must not spend the approved fingerprint before effect admission.
    expect(
      checkClientVoiceToolConfirmationPolicy({
        agentId: "main",
        voiceSessionId: VOICE_SESSION_ID,
        runId,
        toolName: "message",
        toolParams: SEND,
        isConfirmable: () => true,
      }).allowed,
    ).toBe(true);
  });

  it("refuses an unavailable native confirmation owner instead of treating it as a legacy client", async () => {
    const runId = "run-missing-confirmation-owner";
    bindVoiceRuns([runId]);
    vi.mocked(clientVoiceSession.isClientVoiceSessionConfirmable).mockRejectedValue(
      new Error("voice owner replaced"),
    );
    const tool = createMessageTool(runId);
    await expect(tool.run("missing-owner")).rejects.toThrow("voice owner replaced");
    expect(tool.execute).not.toHaveBeenCalled();
  });
});
