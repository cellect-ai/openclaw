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
