import { expect, it, onTestFinished, vi } from "vitest";
import { makeCronJob } from "../../../cron/delivery.test-helpers.js";
import type { AgentRuntimeIdentity } from "../../../gateway/agent-runtime-identity-token.js";
import type { SessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import {
  createRequesterInitialTransferFixture,
  markRequesterTurnYieldedWithAuthority,
} from "../registry/subagent-registry-requester-yield.test-support.js";
import { copySubagentRunRuntimeOwner } from "../registry/subagent-run-generation.js";
import {
  registryRuntimeMock,
  wakeParams,
} from "./subagent-announce.requester-settle-fixture.test-support.js";
import {
  REQUESTER,
  deliverSpy,
  makeSettledChild,
} from "./subagent-announce.requester-settle-wake.test-support.js";

vi.mock("../../../gateway/session-sharing-preparation.js", () => ({
  prepareSessionMutationFacts: async (params: { agentId: string; sessionKey: string }) => {
    let active = true;
    const target = {
      agentId: params.agentId,
      canonicalKey: params.sessionKey,
      storeKey: params.sessionKey,
      storeKeys: [params.sessionKey],
      storePath: "/synthetic/requester.sqlite",
    };
    return {
      storageTarget: target,
      bindCreation: vi.fn(),
      readCurrent: () => {
        if (!active) {
          throw new Error("Requester session facts retired");
        }
        return {
          target: { ...target, entry: { sessionId: "sess-main", updatedAt: 1 } },
          membership: new Set(),
        };
      },
      release: () => {
        active = false;
      },
    };
  },
}));

const { maybeWakeRequesterAfterAllChildrenSettled } =
  await import("./subagent-announce.requester-settle-wake.js");

const requesterKinds = ["automation manager", "Fi Matrix requester"] as const;

it.each(requesterKinds)("retains only the original access for a yielded %s", verifyRequesterYield);

async function verifyRequesterYield(kind: (typeof requesterKinds)[number]) {
  const { withCronManagementGrant } =
    await import("../../../gateway/cron-creator-authority-grant.js");
  const { cronJobMatchesCallerScope, readCronCallerScope } =
    await import("../../../gateway/server-methods/cron-caller-scope.js");
  const { resolveGatewayCronCreatorAuthorityAdmission } =
    await import("../../../gateway/server-methods/cron-creator-authority-admission.js");
  const { createSyntheticPluginRuntimeClient } =
    await import("../../../gateway/server-plugin-runtime-client.js");
  const {
    claimAgentRunDelegatedAuthority,
    registerAgentRunContext,
    releaseAgentRunDelegatedAuthority,
  } = await import("../../../infra/agent-run-registry.js");
  const { createTestAdmittedRunContext } =
    await import("../../admitted-run-context.test-support.js");
  const {
    getAdmittedRunDelegatedAuthority,
    prepareSystemAgentRunAdmission,
    resolveAdmittedRunRequesterContinuation,
  } = await import("../../admitted-run-context.js");
  const {
    bindActiveCronCreatorAuthorityResolver,
    bindActiveOperatorTurnAuthority,
    bindCronManagementGrant,
    bindCronRequesterGrant,
    bindRequesterOwnerIdentity,
    createCronCreatorAuthorityCapability,
    runWithCronCreatorAuthorityResolver,
    runWithCronCreatorAuthorityCapability,
  } = await import("../../cron-creator-authority-context.js");
  const { withGatewayToolCallerIdentity } = await import("../../tools/gateway-caller-context.js");
  const { settleRequesterTurnAfterSessionSpawns } =
    await import("../registry/subagent-registry-requester-yield.js");
  const sourceRunId = "admin-requester";
  let child = makeSettledChild({
    runId: "run-b",
    requesterAgentId: "main",
    requesterTurnRunId: sourceRunId,
    completion: { required: true },
    requesterSettleWake: undefined,
  });
  const runs = new Map([[child.runId, child]]);
  const transfer = createRequesterInitialTransferFixture(runs, () => {});
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);
  const original = createTestAdmittedRunContext(sourceRunId).operationalRunInstance;
  const originalAuthority = claimAgentRunDelegatedAuthority(original);
  registerAgentRunContext(sourceRunId, {
    sessionKey: REQUESTER,
    sessionId: "sess-main",
    agentId: "main",
  });
  onTestFinished(() => {
    releaseAgentRunDelegatedAuthority(originalAuthority);
  });
  const requesterOwner =
    kind === "Fi Matrix requester"
      ? {
          channel: "matrix",
          accountId: "shapeadmin",
          senderId: "@requester:matrix.test",
          sourceTurnId: "original-source",
          chatId: "!close:matrix.test",
          eventId: "$close-request",
          isCurrent: () => true,
        }
      : undefined;
  const originalCapability = createCronCreatorAuthorityCapability(
    sourceRunId,
    requesterOwner ? { kind: "external", channel: "matrix" } : { kind: "unknown" },
    requesterOwner ? undefined : { source: "control-ui-admin" },
    undefined,
    undefined,
    requesterOwner,
  )!;
  await runWithCronCreatorAuthorityCapability(originalCapability, () =>
    withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: REQUESTER, approvalAuthority: originalAuthority },
      async () => {
        if (requesterOwner) {
          expect(
            bindRequesterOwnerIdentity({
              runId: sourceRunId,
              sessionKey: REQUESTER,
              sessionId: "sess-main",
              agentId: "main",
            }),
          ).toBeUndefined();
          expect(bindActiveOperatorTurnAuthority(sourceRunId)).toBeUndefined();
          expect(bindCronRequesterGrant(sourceRunId)).toBeUndefined();
          expect(
            runWithCronCreatorAuthorityResolver({
              runId: sourceRunId,
              resolve: async () => {
                throw new Error("must not mint a cron grant");
              },
              run: () => bindActiveCronCreatorAuthorityResolver(sourceRunId),
            }),
          ).toBeUndefined();
        }
        const requester = {
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
          requesterTurnRunId: sourceRunId,
        };
        expect(await markRequesterTurnYieldedWithAuthority({ ...requester, runs, transfer })).toBe(
          1,
        );
        expect(
          await settleRequesterTurnAfterSessionSpawns({
            ...requester,
            requesterYielded: true,
            acceptedSessionSpawns: [
              {
                runId: child.runId,
                childSessionKey: child.childSessionKey,
                expectsCompletionMessage: true,
              },
            ],
            runs,
            transfer,
            schedule: () => {},
          }),
        ).toBe(true);
      },
    ),
  );
  const published = runs.get(child.runId)!;
  child = copySubagentRunRuntimeOwner(published, { ...published });
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);
  releaseAgentRunDelegatedAuthority(originalAuthority);
  expect(originalCapability.active).toBe(false);

  const job = makeCronJob({
    id: "existing-maintenance-job",
    agentId: "main",
    sessionKey: REQUESTER,
    sessionTarget: "main",
    scheduledToolPolicy: { version: 1, mode: "trusted" },
  });
  let canManage = false;
  let observedRequester = false;
  deliverSpy.mockImplementationOnce(async (params) => {
    const dispatch = async () => {
      const runId = String(params.directIdempotencyKey);
      const admission = resolveGatewayCronCreatorAuthorityAdmission({
        runId,
        resolvedSessionKey: REQUESTER,
        sessionId: "sess-main",
        client: createSyntheticPluginRuntimeClient(),
        request: { message: String(params.triggerMessage), idempotencyKey: runId },
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: child.childSessionKey,
          sourceTool: String(params.sourceTool),
        },
        isOneShotModelRun: false,
      });
      if (admission) {
        const prepared = prepareSystemAgentRunAdmission({}, runId, "main", "requester-settlement");
        const context = await prepared.admit("embedded");
        const { operationalRunInstance } = context;
        const authority = getAdmittedRunDelegatedAuthority(context)!;
        registerAgentRunContext(runId, {
          agentId: "main",
          sessionKey: REQUESTER,
          sessionId: "sess-main",
          delegatedAuthority: authority,
        });
        const identity: AgentRuntimeIdentity = {
          kind: "agentRuntime",
          agentId: "main",
          sessionKey: REQUESTER,
          operationalRunInstance,
          delegatedAuthority: { kind: "local", ...authority },
        };
        const client = createSyntheticPluginRuntimeClient();
        client.internal!.agentRuntimeIdentity = identity;
        expect(cronJobMatchesCallerScope({ job, callerScope: readCronCallerScope(client) })).toBe(
          false,
        );
        const capability = createCronCreatorAuthorityCapability(
          runId,
          admission.callerOrigin,
          admission.managementEntitlement,
          admission.isCurrent,
          undefined,
          admission.requesterOwner,
        )!;
        admission.bindRunScope?.(capability);
        try {
          await runWithCronCreatorAuthorityCapability(capability, () =>
            withGatewayToolCallerIdentity(
              { agentId: "main", sessionKey: REQUESTER, approvalAuthority: authority },
              async () => {
                child.requesterSettleWake = undefined;
                runs.delete(child.runId);
                if (requesterOwner) {
                  expect(capability.requesterOwner).toBe(requesterOwner);
                  expect(capability.requesterOwner?.isCurrent()).toBe(true);
                  const proof = resolveAdmittedRunRequesterContinuation({
                    runId,
                    sessionKey: REQUESTER,
                    sessionId: "sess-main",
                  });
                  expect(proof).toMatchObject({
                    channel: requesterOwner.channel,
                    accountId: requesterOwner.accountId,
                    senderId: requesterOwner.senderId,
                    chatId: requesterOwner.chatId,
                    eventId: requesterOwner.eventId,
                    sourceTurnId: requesterOwner.sourceTurnId,
                    runId,
                    sessionKey: REQUESTER,
                    sessionId: "sess-main",
                  });
                  expect(proof?.assertCurrent).not.toThrow();
                  expect(
                    resolveAdmittedRunRequesterContinuation({
                      runId,
                      sessionKey: REQUESTER,
                      sessionId: "replacement",
                    }),
                  ).toBeUndefined();
                  expect(
                    bindRequesterOwnerIdentity({
                      runId,
                      sessionKey: REQUESTER,
                      sessionId: "sess-main",
                      agentId: "main",
                      commandOwnerOnly: true,
                    }),
                  ).toBeUndefined();
                  expect(bindCronManagementGrant(runId)).toBeUndefined();
                  expect(bindCronRequesterGrant(runId)).toBeUndefined();
                  expect(bindActiveOperatorTurnAuthority(runId)).toBeUndefined();
                  expect(
                    runWithCronCreatorAuthorityResolver({
                      runId,
                      resolve: async () => {
                        throw new Error("must not mint a cron grant");
                      },
                      run: () => bindActiveCronCreatorAuthorityResolver(runId),
                    }),
                  ).toBeUndefined();
                  observedRequester = true;
                  return;
                }
                const management = bindCronManagementGrant(runId)!;
                expect(management.managementOnly).toBe(true);
                await withCronManagementGrant(
                  management.mint("cron.update")!,
                  identity,
                  "cron.update",
                  async () => {
                    canManage = cronJobMatchesCallerScope({
                      job,
                      callerScope: readCronCallerScope(client),
                    });
                  },
                );
              },
            ),
          );
        } finally {
          prepared.close();
        }
      }
      return { delivered: true as const, path: "direct" as const };
    };
    const caller = (params as { controllerInput?: SessionControllerInput }).controllerInput
      ?.continuationCaller;
    return caller ? caller.run(dispatch) : dispatch();
  });
  expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams())).toBe(true);
  expect(canManage).toBe(!requesterOwner);
  expect(observedRequester).toBe(Boolean(requesterOwner));
}

it("preserves Matrix requester owner when a single completionTarget=parent child finishes before sessions_yield", async () => {
  const { resolveGatewayCronCreatorAuthorityAdmission } =
    await import("../../../gateway/server-methods/cron-creator-authority-admission.js");
  const { createSyntheticPluginRuntimeClient } =
    await import("../../../gateway/server-plugin-runtime-client.js");
  const {
    claimAgentRunDelegatedAuthority,
    registerAgentRunContext,
    releaseAgentRunDelegatedAuthority,
  } = await import("../../../infra/agent-run-registry.js");
  const { createTestAdmittedRunContext } =
    await import("../../admitted-run-context.test-support.js");
  const {
    getAdmittedRunDelegatedAuthority,
    prepareSystemAgentRunAdmission,
    resolveAdmittedRunRequesterContinuation,
  } = await import("../../admitted-run-context.js");
  const { createCronCreatorAuthorityCapability, runWithCronCreatorAuthorityCapability } =
    await import("../../cron-creator-authority-context.js");
  const { withGatewayToolCallerIdentity } = await import("../../tools/gateway-caller-context.js");
  const { settleRequesterTurnAfterSessionSpawns } =
    await import("../registry/subagent-registry-requester-yield.js");
  const { prepareRequesterFollowupAuthority } = await import("../requester-cron-authority.js");

  const sourceRunId = "matrix-parent-07069495";
  const requesterOwner = {
    channel: "matrix",
    accountId: "shapeadminprod",
    senderId: "@requester:matrix.test",
    sourceTurnId: "turn-07069495",
    chatId: "!room:matrix.test",
    eventId: "$event-07069495",
    isCurrent: () => true,
  };
  // Step 1: Parent spawns 1 child with completionTarget="parent".
  let child = makeSettledChild({
    runId: "cdd89d97",
    requesterAgentId: "main",
    requesterTurnRunId: sourceRunId,
    completionTarget: "parent",
    completionRequesterSessionId: "sess-main",
    execution: { status: "running", startedAt: 2_000 },
    completion: { required: true },
    delivery: { status: "pending" },
    requesterSettleWake: undefined,
  });
  const runs = new Map([[child.runId, child]]);
  const transfer = createRequesterInitialTransferFixture(runs, () => {});
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);

  const original = createTestAdmittedRunContext(sourceRunId).operationalRunInstance;
  const originalAuthority = claimAgentRunDelegatedAuthority(original);
  registerAgentRunContext(sourceRunId, {
    sessionKey: REQUESTER,
    sessionId: "sess-main",
    agentId: "main",
  });
  onTestFinished(() => {
    releaseAgentRunDelegatedAuthority(originalAuthority);
  });
  const originalCapability = createCronCreatorAuthorityCapability(
    sourceRunId,
    { kind: "external", channel: "matrix" },
    undefined,
    undefined,
    undefined,
    requesterOwner,
  )!;

  await runWithCronCreatorAuthorityCapability(originalCapability, () =>
    withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: REQUESTER, approvalAuthority: originalAuthority },
      async () => {
        // Followup authority captured at spawn time.
        const followup = await prepareRequesterFollowupAuthority({
          requesterTurnRunId: sourceRunId,
          requesterAgentId: "main",
          requesterSessionKey: REQUESTER,
          requesterSessionId: "sess-main",
          sourceSessionKey: child.childSessionKey,
        });
        expect(followup).toBeDefined();
        followup!.bind({ entry: child, runs });

        // Step 2: Child finishes 17s later BEFORE parent calls sessions_yield().
        // Because completionTarget="parent" and parent is live, delivery stays pending with waiting handoff.
        child = copySubagentRunRuntimeOwner(child, {
          ...child,
          execution: {
            status: "terminal",
            startedAt: 2_000,
            endedAt: 19_000,
            outcome: { status: "ok" },
          },
          completion: {
            required: true,
            resultText: "Child completed before yield",
            capturedAt: 19_000,
          },
          delivery: {
            status: "pending",
            requesterDelivery: { state: "waiting", blockingRunId: sourceRunId },
          },
        });
        runs.set(child.runId, child);
        registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);

        // Step 3: Parent now calls sessions_yield() and settles its yielded turn.
        const requester = {
          requesterSessionKey: REQUESTER,
          requesterAgentId: "main",
          requesterTurnRunId: sourceRunId,
        };
        expect(await markRequesterTurnYieldedWithAuthority({ ...requester, runs, transfer })).toBe(
          1,
        );
        const scheduled: Array<{ runId: string; kind: string }> = [];
        expect(
          await settleRequesterTurnAfterSessionSpawns({
            ...requester,
            requesterYielded: true,
            acceptedSessionSpawns: [
              {
                runId: child.runId,
                childSessionKey: child.childSessionKey,
                expectsCompletionMessage: true,
              },
            ],
            runs,
            transfer,
            schedule: (runId, _entry, kind) => {
              scheduled.push({ runId, kind });
            },
          }),
        ).toBe(true);
        expect(scheduled).toEqual([
          { runId: "cdd89d97", kind: "completion" },
          { runId: "cdd89d97", kind: "settle" },
        ]);
      },
    ),
  );

  // Step 4: Parent turn has ended; settle wake carries requesterOwner through subagent_settle.
  const published = runs.get(child.runId)!;
  expect(published.requesterTurnRunId).toBeUndefined();
  expect(published.requesterSettleWake).toMatchObject({
    requesterYieldBatch: true,
    afterRequesterYield: true,
    yieldedFinalDeliverable: true,
    rearmGeneration: 1,
    batchRunIds: ["cdd89d97"],
  });
  child = copySubagentRunRuntimeOwner(published, { ...published });
  registryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([child]);
  releaseAgentRunDelegatedAuthority(originalAuthority);
  expect(originalCapability.active).toBe(false);

  let observedContinuation: ReturnType<typeof resolveAdmittedRunRequesterContinuation>;
  deliverSpy.mockImplementationOnce(async (params) => {
    const dispatch = async () => {
      const runId = String(params.directIdempotencyKey);
      expect(params.sourceTool).toBe("subagent_settle");
      const admission = resolveGatewayCronCreatorAuthorityAdmission({
        runId,
        resolvedSessionKey: REQUESTER,
        sessionId: "sess-main",
        client: createSyntheticPluginRuntimeClient(),
        request: { message: String(params.triggerMessage), idempotencyKey: runId },
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: child.childSessionKey,
          sourceTool: String(params.sourceTool),
        },
        isOneShotModelRun: false,
      });
      expect(admission?.requesterOwner).toBe(requesterOwner);
      const prepared = prepareSystemAgentRunAdmission({}, runId, "main", "requester-settlement");
      const context = await prepared.admit("embedded");
      const authority = getAdmittedRunDelegatedAuthority(context)!;
      registerAgentRunContext(runId, {
        agentId: "main",
        sessionKey: REQUESTER,
        sessionId: "sess-main",
        delegatedAuthority: authority,
      });
      const capability = createCronCreatorAuthorityCapability(
        runId,
        admission!.callerOrigin,
        admission!.managementEntitlement,
        admission!.isCurrent,
        undefined,
        admission!.requesterOwner,
      )!;
      admission!.bindRunScope?.(capability);
      try {
        await runWithCronCreatorAuthorityCapability(capability, () =>
          withGatewayToolCallerIdentity(
            { agentId: "main", sessionKey: REQUESTER, approvalAuthority: authority },
            async () => {
              observedContinuation = resolveAdmittedRunRequesterContinuation({
                runId,
                sessionKey: REQUESTER,
                sessionId: "sess-main",
              });
            },
          ),
        );
      } finally {
        prepared.close();
      }
      return { delivered: true as const, path: "direct" as const };
    };
    const caller = (params as { controllerInput?: SessionControllerInput }).controllerInput
      ?.continuationCaller;
    return caller ? caller.run(dispatch) : dispatch();
  });

  expect(await maybeWakeRequesterAfterAllChildrenSettled(wakeParams({ settledEntry: child }))).toBe(
    true,
  );
  expect(observedContinuation).toMatchObject({
    channel: "matrix",
    accountId: "shapeadminprod",
    senderId: "@requester:matrix.test",
    chatId: "!room:matrix.test",
    eventId: "$event-07069495",
    sourceTurnId: "turn-07069495",
  });
});
