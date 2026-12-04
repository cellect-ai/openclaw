import { vi } from "vitest";
import { createMockSubsystemLogger } from "../../../test/helpers/mock-subsystem-logger.js";
import type { OperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { testing as embeddedRunsTesting } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { createTalkClientAgentConsultRunner } from "./client-agent-consult.js";
import {
  config,
  coreParams,
  mocks,
  type ConsultParams,
} from "./client-gateway-control.agent-consult.test-support.js";
import {
  resolveTalkAgentConsultAuthority,
  type TalkAgentConsultAuthority,
} from "./client-tool-authority.js";
import { registerTalkVoiceSession } from "./voice-selection.js";

function readOnlyConsultAuthority() {
  const client = sharingPolicyClient({ scopes: ["operator.read"] });
  return resolveTalkAgentConsultAuthority(client.connect.scopes, client);
}

export function createConsultRunner(
  overrides: Partial<Parameters<typeof createTalkClientAgentConsultRunner>[0]> = {},
) {
  return createTalkClientAgentConsultRunner({
    config,
    authority: readOnlyConsultAuthority(),
    context: { logGateway: createMockSubsystemLogger("gateway/test") },
    sessionTarget: {
      agentId: "researcher",
      sessionKey: "main",
      canonicalKey: "agent:researcher:talk",
      storePath: "/tmp/sessions",
      assertCurrent: vi.fn(),
    },
    getVoiceSessionId: () => "voice-session",
    initialItems: [],
    registerRun: vi.fn(async () => ({ release: vi.fn(), isCurrent: () => true })),
    ...overrides,
  });
}

export function createRunner(
  registerRun: NonNullable<
    Parameters<typeof createTalkClientAgentConsultRunner>[0]["registerRun"]
  > = vi.fn(async () => ({ release: vi.fn(), isCurrent: () => true })),
  authority: TalkAgentConsultAuthority = {
    ...readOnlyConsultAuthority(),
    senderIsOwner: false,
    toolsAllow: ["read"],
  },
  options: { ownerConnId?: string; sessionCapsule?: string; detachLiveRoot?: boolean } = {},
) {
  return createConsultRunner({ registerRun, authority, ...options });
}

export function resetConsultFixture() {
  vi.clearAllMocks();
  embeddedRunsTesting.resetActiveEmbeddedRuns();
  mocks.createOperationalRunInstanceRef.mockImplementation((runId: string) => ({
    instanceId: `instance:${runId}`,
    runId,
  }));
  mocks.prepareAgentRunAdmission.mockImplementation(
    (params: { operationalRunInstance: OperationalRunInstanceRef }) => ({
      operationalRunInstance: params.operationalRunInstance,
      admit: vi.fn(),
      close: mocks.close,
    }),
  );
  mocks.runEmbeddedAgentCore.mockResolvedValue({
    payloads: [],
    meta: { durationMs: 0, terminalReply: { disposition: "visible", text: "done" } },
  });
  mocks.controlTalkAgentRun.mockResolvedValue({
    ok: true,
    mode: "steer",
    sessionKey: "agent:researcher:talk",
    sessionId: "session-talk",
    active: true,
    queued: true,
    target: "embedded",
    message: "Steering accepted.",
    speak: true,
    show: true,
    suppress: false,
  });
  mocks.consultRealtimeVoiceAgent.mockImplementation(async (params: ConsultParams) => {
    await params.onRunStarted?.({
      runId: "run-talk",
      sessionId: "session-talk",
      timeoutMs: 60_000,
    });
    await params.agentRuntime.runEmbeddedAgent({
      ...coreParams,
      ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    });
    return { text: "done" };
  });
}

export function registerConsultVoiceSession() {
  return registerTalkVoiceSession({
    voiceSessionId: "voice-session",
    connId: "voice-fixture",
    sessionTarget: {
      agentId: "researcher",
      sessionKey: "main",
      canonicalKey: "agent:researcher:talk",
      storePath: "/tmp/sessions",
      assertCurrent: vi.fn(),
    },
    selection: { provider: "fixture", voices: [], canChange: false },
    launch: { provider: "fixture" },
    providerReady: true,
  });
}

/** A browser call the way client-create builds it: its own root, released with the voice session. */
export function createDetachedCall() {
  const runner = createRunner(undefined, undefined, { detachLiveRoot: true });
  const closeVoice = registerConsultVoiceSession();
  return {
    runner,
    close: () => {
      closeVoice();
      runner.liveRoot?.release();
    },
  };
}
