import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveStateDir } from "../../../config/paths.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as agentRuns from "../../../infra/agent-run-registry.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import * as cronContext from "../../cron-creator-authority-context.js";
import { runSpawnPipeline } from "../../spawn-pipeline.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import * as requesterCron from "../requester-cron-authority.js";
import { withQueuedRegistrationFixture } from "./subagent-registry-queued-registration.test-support.js";
import type { SubagentLaunchManager } from "./subagent-registry-run-launch.js";

const mocks = vi.hoisted(() => ({
  register: vi.fn<SubagentLaunchManager["registerSubagentRun"]>(),
  runtimeConfig: {} as OpenClawConfig,
}));
vi.mock("../../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../config/config.js")>();
  return {
    ...actual,
    getRuntimeConfig: () => mocks.runtimeConfig,
  };
});
vi.mock("./subagent-registry.js", () => ({
  registerSubagentRun: mocks.register,
}));

const REQUESTER_SESSION_KEY = "agent:main:matrix:channel:!room:matrix.test:thread:$root";
const REQUESTER_SESSION_ID = "requester-session-1";

afterEach(() => {
  requesterCron.revokeRequesterCronAuthority(REQUESTER_SESSION_KEY);
  mocks.runtimeConfig = {};
  vi.restoreAllMocks();
});

it("binds requester followup authority through runSpawnPipeline for non-yielded Matrix spawns", async () => {
  await withQueuedRegistrationFixture(async (f) => {
    mocks.register.mockImplementation(f.manager.registerSubagentRun);
    const cfg = {
      session: { store: path.join(resolveStateDir(), "spawn-followup-sessions.sqlite") },
    } satisfies OpenClawConfig;
    mocks.runtimeConfig = cfg;
    f.options.getRuntimeConfig = () => cfg;
    await replaceSessionEntry(
      {
        agentId: "main",
        sessionKey: REQUESTER_SESSION_KEY,
        storePath: cfg.session.store,
      },
      {
        sessionId: REQUESTER_SESSION_ID,
        updatedAt: Date.now(),
        lifecycleRevision: "rev-1",
      },
    );

    const sourceRunId = "matrix-parent-turn-1";
    const requesterOwner = {
      channel: "matrix",
      accountId: "shapeadminprod",
      senderId: "@alex=40cellect=2eai:matrix.cellect.ai",
      sourceTurnId: "source-turn-1",
      chatId: "!room:matrix.test",
      eventId: "$original-event",
      isCurrent: () => true,
    };
    const { operationalRunInstance } = createTestAdmittedRunContext(sourceRunId);
    const delegatedAuthority = agentRuns.claimAgentRunDelegatedAuthority(operationalRunInstance);
    agentRuns.registerAgentRunContext(sourceRunId, {
      agentId: "main",
      sessionKey: REQUESTER_SESSION_KEY,
      sessionId: REQUESTER_SESSION_ID,
      delegatedAuthority,
    });
    const capability = cronContext.createCronCreatorAuthorityCapability(
      sourceRunId,
      { kind: "external", channel: "matrix" },
      undefined,
      undefined,
      undefined,
      requesterOwner,
    )!;

    let registeredRunId = "";
    try {
      await cronContext.runWithCronCreatorAuthorityCapability(capability, () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: REQUESTER_SESSION_KEY,
            operationalRunInstance,
            approvalAuthority: delegatedAuthority,
          },
          async () => {
            const withRequesterAuthority = cronContext.bindRequesterYieldCronAuthority(sourceRunId);
            const result = await runSpawnPipeline({
              adapter: {
                initialize: async () => ({}),
                dispatchTurn: async () => ({ runId: "non-yielded-child-1" }),
                cleanupOnFailure: async () => {},
              },
              withRequesterAuthority,
              progressSessionKey: REQUESTER_SESSION_KEY,
              buildRegistration: (_state, runId) => ({
                ...f.registration,
                runId,
                requesterTurnRunId: sourceRunId,
                requesterSessionKey: REQUESTER_SESSION_KEY,
                controllerSessionKey: REQUESTER_SESSION_KEY,
                requesterAgentId: "main",
                completionRequesterSessionId: REQUESTER_SESSION_ID,
                completionRequesterLifecycleRevision: "rev-1",
                expectsCompletionMessage: true,
                completionTarget: "parent",
                collect: false,
                queued: false,
              }),
            });
            expect(result).toMatchObject({ ok: true, runId: "non-yielded-child-1" });
            registeredRunId = result.ok ? result.runId : "";
          },
        ),
      );
    } finally {
      agentRuns.releaseAgentRunDelegatedAuthority(delegatedAuthority);
      agentRuns.clearAgentRunContext(sourceRunId);
    }

    // Parent turn has finished without calling sessions_yield.
    expect(capability.active).toBe(false);
    const entry = f.runs.get(registeredRunId);
    expect(entry).toBeDefined();

    // Child completion wake recovers the original Matrix requester owner.
    const announceRunId = "announce:v1:child:non-yielded-child-1";
    const continuationCaller = requesterCron.captureRequesterFollowupContinuationCaller(
      entry!,
      announceRunId,
    );
    expect(continuationCaller).toBeDefined();
    await continuationCaller!.run(async () => {
      const admission = requesterCron.consumeRequesterCronAuthorityAdmission({
        runId: announceRunId,
        sessionKey: REQUESTER_SESSION_KEY,
        sessionId: REQUESTER_SESSION_ID,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: entry!.childSessionKey,
          sourceTool: "subagent_announce",
        },
      });
      expect(admission).toBeDefined();
      expect(admission?.requesterOwner).toBe(requesterOwner);
      expect(admission?.isCurrent()).toBe(true);
      admission?.release?.();
    });
  });
});
