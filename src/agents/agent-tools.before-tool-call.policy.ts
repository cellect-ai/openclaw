import { isDeepStrictEqual } from "node:util";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { freezeDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { lookupHookFiEnvironment } from "../infra/hook-fi-environment.js";
import {
  lookupMailWakeSourceLock,
  lookupMailWakeSessionKey,
  lookupMailWakeEnvironment,
} from "../infra/mail-wake-source-lock.js";
import { buildAgentHookContextExecRequestFields } from "../plugins/hook-agent-context.js";
import { cloneHookIsolationValue } from "../plugins/hook-isolation.js";
import { getGlobalHookRunnerRegistry } from "../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { deriveToolParams } from "../plugins/host-tool-param-parsers.js";
import {
  getTrustedToolPolicyDiagnosticEntries,
  hasTrustedToolPolicies,
  runTrustedToolPolicies,
} from "../plugins/trusted-tool-policy.js";
import type {
  PluginApprovalResolution,
  PluginHookToolInputKind,
  PluginHookToolKind,
} from "../plugins/types.js";
import { consumeClientVoiceToolConfirmationPolicy } from "../talk/client-voice-confirmation.js";
import {
  isClientVoiceSessionConfirmable,
  resolveClientVoiceRunBinding,
} from "../talk/client-voice-session.js";
import { isPlainObject } from "../utils.js";
import {
  attachOrdinaryApproval,
  cancelPendingToolApproval,
  mergeParamsWithApprovalOverrides,
  readNativeApprovalPreflight,
  resolveBeforeToolCallApprovalOutcome,
} from "./agent-tools.before-tool-call.approval.js";
import {
  beforeToolCallLog as log,
  resolveToolErrorDiagnostic,
  unwrapErrorCause,
} from "./agent-tools.before-tool-call.diagnostics.js";
import type {
  BeforeToolCallPolicyDiagnosticState,
  HookContext,
  HookOutcome,
} from "./agent-tools.before-tool-call.types.js";
import { hasMixedCliInput } from "./cli-runner/input-attribution.js";
import {
  getCodeModeExecBeforeHookMetadataForToolKind,
  reconcileCodeModeExecBeforeHookParams,
} from "./code-mode-control-tools.js";
import { resolveMailWakeToolRefusal } from "./mail-wake-tool-policy.js";
import type { OperationalRunInstanceRef } from "./operational-run-instance.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { isCurrentSourcePlainMessageReply } from "./tools/current-source-message-reply.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const BEFORE_TOOL_CALL_HOOK_FAILURE_REASON =
  "Tool call blocked because before_tool_call hook failed";

function markPrivateDecision(
  outcome: HookOutcome,
  marker: "genericDecision" | "ownerDecision",
): void {
  Object.defineProperty(outcome, marker, { value: true });
}

export function getBeforeToolCallPolicyDiagnosticState(): BeforeToolCallPolicyDiagnosticState {
  const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
  return {
    hasBeforeToolCallHook: getGlobalHookRunner()?.hasHooks("before_tool_call") === true,
    trustedToolPolicies: getTrustedToolPolicyDiagnosticEntries(policyRegistry),
  };
}

export function hasBeforeToolCallPolicy(): boolean {
  return (
    getGlobalHookRunner()?.hasHooks("before_tool_call") === true ||
    hasTrustedToolPolicies(getGlobalHookRunnerRegistry() ?? undefined)
  );
}

/** Consume voice approval only after tool-owned finalization produces execution params. */
export async function consumeFinalClientVoiceToolConfirmation(args: {
  toolName: string;
  toolKind?: PluginHookToolKind;
  toolCallId?: string;
  params: unknown;
  ctx?: HookContext;
  assertCurrent: () => void;
}) {
  // Nested catalog calls are gated individually; the script wrapper is not itself an action.
  if (
    getCodeModeExecBeforeHookMetadataForToolKind({ toolKind: args.toolKind, params: args.params })
  ) {
    return { allowed: true as const };
  }
  const runId = args.ctx?.runId;
  const voiceRun = resolveClientVoiceRunBinding(runId);
  let confirmable: boolean | undefined;
  if (voiceRun) {
    if (!runId) throw new Error("Voice confirmation requires its bound run");
    confirmable = await isClientVoiceSessionConfirmable(voiceRun, runId);
  }
  args.assertCurrent();
  const currentConfirmable = confirmable;
  return consumeClientVoiceToolConfirmationPolicy({
    agentId: voiceRun?.agentId,
    voiceSessionId: voiceRun?.voiceSessionId,
    runId: args.ctx?.runId,
    toolCallId: args.toolCallId,
    toolName: normalizeToolPolicyName(args.toolName || "tool"),
    toolParams: args.params,
    isCurrentSourceMessageSend: isCurrentSourceMessageSendForTurn(
      args.toolName,
      args.params,
      args.ctx,
    ),
    ...(currentConfirmable !== undefined ? { isConfirmable: () => currentConfirmable } : {}),
  });
}

/** Only exempt a plain message reply routed to the exact conversation that initiated the voice turn. */
function isCurrentSourceMessageSendForTurn(
  toolName: string,
  toolParams: unknown,
  ctx: HookContext | undefined,
): boolean {
  return isCurrentSourcePlainMessageReply({
    toolName: normalizeToolPolicyName(toolName || "tool"),
    toolParams,
    currentChannelProvider: ctx?.turnSourceChannel,
    currentChannelId: ctx?.turnSourceTo,
  });
}

export function runBeforeToolCallHook(args: {
  toolName: string;
  params: unknown;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  attemptId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  /** Decision-only callers cannot apply replacement arguments. */
  requiresUnchangedParams?: boolean;
  approvalMode?: "request" | "report" | "deny" | "defer";
}): Promise<HookOutcome> {
  return runBeforeToolCallHookForRun(args);
}

export async function runBeforeToolCallHookForRun(
  args: Parameters<typeof runBeforeToolCallHook>[0],
  nativeRun?: OperationalRunInstanceRef,
): Promise<HookOutcome> {
  const toolName = normalizeToolPolicyName(args.toolName || "tool");
  const params = args.params;
  // A requester continuation does not yet carry the Fi mail source receipt.
  // Refuse its creation before any child/session authority is minted. The
  // exact active host run owns this check; tool parameters cannot clear it.
  // Recording this run's own result stays allowed.
  const mailWakeRefusal = lookupMailWakeSessionKey(args.ctx?.runId, args.ctx?.sessionKey)
    ? resolveMailWakeToolRefusal({ toolName, toolParams: params })
    : undefined;
  if (mailWakeRefusal) {
    return {
      blocked: true,
      kind: "veto",
      deniedReason: "plugin-before-tool-call",
      reason: mailWakeRefusal,
      params,
    };
  }
  if (args.ctx?.awaitSessionDiffBaseline) {
    await args.ctx.awaitSessionDiffBaseline();
    args.signal?.throwIfAborted();
  }
  try {
    const hookRunner = getGlobalHookRunner();
    const hasBeforeToolCallHooks = hookRunner?.hasHooks("before_tool_call") === true;
    const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
    const shouldRunTrustedPolicies = hasTrustedToolPolicies(policyRegistry);
    const nativeRefusal = readNativeApprovalPreflight(args);
    const fixedInput = args.requiresUnchangedParams
      ? { snapshot: cloneHookIsolationValue("before_tool_call", params) }
      : undefined;
    const normalizedParams = isPlainObject(params) ? params : {};
    if (!shouldRunTrustedPolicies && !hasBeforeToolCallHooks) {
      return { blocked: false, params };
    }
    const deriveOptions =
      args.ctx?.cwd || args.ctx?.sandbox
        ? {
            ...(args.ctx.cwd ? { cwd: args.ctx.cwd } : {}),
            ...(args.ctx.remoteCwd ? { remoteCwd: true } : {}),
            ...(args.ctx.sandbox ? { sandbox: args.ctx.sandbox } : {}),
            ...(args.signal ? { signal: args.signal } : {}),
          }
        : undefined;
    const derivedToolParams = await deriveToolParams(toolName, normalizedParams, deriveOptions);
    const deriveToolEventParams = async (candidateParams: Record<string, unknown>) => {
      const derived = await deriveToolParams(toolName, candidateParams, deriveOptions);
      return derived.derivedPaths ? { derivedPaths: derived.derivedPaths } : {};
    };
    const toolIdentity = {
      ...(args.toolKind && { toolKind: args.toolKind }),
      ...(args.toolInputKind && { toolInputKind: args.toolInputKind }),
    };
    const buildToolContext = (identity: typeof toolIdentity) => ({
      toolName,
      ...identity,
      hookSourceLockCapability: lookupMailWakeSourceLock(args.ctx?.runId, args.ctx?.sessionKey),
      hookMailWakeSessionKey: lookupMailWakeSessionKey(args.ctx?.runId, args.ctx?.sessionKey),
      hostMailWakeEnvironment: lookupMailWakeEnvironment(args.ctx?.runId, args.ctx?.sessionKey),
      hostHookFiEnvironment: lookupHookFiEnvironment(args.ctx?.runId, args.ctx?.sessionKey),
      ...(args.ctx?.agentId && { agentId: args.ctx.agentId }),
      ...(args.ctx?.sessionKey && { sessionKey: args.ctx.sessionKey }),
      ...(args.ctx?.sessionId && { sessionId: args.ctx.sessionId }),
      ...(args.ctx?.runId && { runId: args.ctx.runId }),
      ...(args.signal ? { abortSignal: args.signal } : {}),
      ...(args.ctx?.trace && { trace: freezeDiagnosticTraceContext(args.ctx.trace) }),
      ...(args.toolCallId && { toolCallId: args.toolCallId }),
      ...(args.ctx?.channelId && { channelId: args.ctx.channelId }),
      ...(args.ctx?.requester ? { requester: args.ctx.requester } : {}),
      ...(args.ctx?.trigger && { trigger: args.ctx.trigger }),
      ...(args.ctx?.requesterContinuation
        ? { requesterContinuation: args.ctx.requesterContinuation }
        : {}),
      ...(args.ctx?.spawnedFrom ? { spawnedFrom: args.ctx.spawnedFrom } : {}),
      ...(args.ctx?.spawnedFromChannel ? { spawnedFromChannel: args.ctx.spawnedFromChannel } : {}),
      ...buildAgentHookContextExecRequestFields(),
    });
    const evaluateTrustedPolicies = async (
      candidateParams: Record<string, unknown>,
      candidateIdentity: typeof toolIdentity,
      candidateDerivedPaths?: readonly string[],
      preserveInvalidAliases = false,
    ) => {
      // Policies form a mutation chain. Reconcile each decision against the prior
      // alias pair so an explicit blank rewrite remains fail-closed.
      let policyChainParams = candidateParams;
      return await runTrustedToolPolicies(
        {
          toolName,
          params: candidateParams,
          ...candidateIdentity,
          ...(args.ctx?.runId && { runId: args.ctx.runId }),
          ...(args.toolCallId && { toolCallId: args.toolCallId }),
          ...(candidateDerivedPaths ? { derivedPaths: candidateDerivedPaths } : {}),
        },
        buildToolContext(candidateIdentity),
        {
          ...(policyRegistry ? { registry: policyRegistry } : {}),
          ...(args.ctx?.config ? { config: args.ctx.config } : {}),
          deriveEvent: deriveToolEventParams,
          normalizeEvent(eventValue) {
            // A second policy pass must not revive aliases explicitly cleared by a hook.
            // Preserve the invalid input for the tool validator while still honoring vetoes.
            if (preserveInvalidAliases) {
              return { params: candidateParams };
            }
            const normalizedEventParams = reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: eventValue.toolKind },
              originalParams: policyChainParams,
              hookParams: policyChainParams,
              adjustedParams: eventValue.params,
            });
            if (!isPlainObject(normalizedEventParams)) {
              return undefined;
            }
            policyChainParams = normalizedEventParams;
            const normalizedEventIdentity = getCodeModeExecBeforeHookMetadataForToolKind({
              toolKind: eventValue.toolKind,
              params: normalizedEventParams,
            });
            return {
              params: normalizedEventParams,
              ...(normalizedEventIdentity
                ? { event: normalizedEventIdentity, ctx: normalizedEventIdentity }
                : {}),
            };
          },
        },
      );
    };
    const trustedPolicyResult = shouldRunTrustedPolicies
      ? await evaluateTrustedPolicies(
          normalizedParams,
          toolIdentity,
          derivedToolParams.derivedPaths,
        )
      : undefined;
    if (trustedPolicyResult?.block) {
      const outcome: HookOutcome = {
        blocked: true,
        kind: "veto",
        deniedReason: "plugin-before-tool-call",
        reason: trustedPolicyResult.blockReason || "Tool call blocked by trusted plugin policy",
        params,
      };
      markPrivateDecision(outcome, "genericDecision");
      return outcome;
    }
    let trustedApprovalParams: unknown;
    let trustedApprovalResolution: PluginApprovalResolution | undefined;
    let trustedApprovalGranted = false;
    if (trustedPolicyResult?.requireApproval) {
      const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
        result: trustedPolicyResult,
        approvalMode: args.approvalMode,
        fixedInput,
        nativeRefusal,
        toolName,
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
        ...(args.ctx ? { ctx: args.ctx } : {}),
        signal: args.signal,
        baseParams: params,
      });
      if (approvalOutcome) {
        if (approvalOutcome.blocked) {
          return approvalOutcome;
        }
        if (approvalOutcome.deferredApproval) {
          return approvalOutcome;
        }
        trustedApprovalParams = approvalOutcome.params;
        trustedApprovalResolution = approvalOutcome.approvalResolution;
        trustedApprovalGranted = true;
      }
    }
    const policyAdjustedParams = trustedApprovalParams ?? trustedPolicyResult?.params ?? params;
    const trustedApprovalBoundary = trustedApprovalGranted;
    const policyAdjustedToolIdentity =
      getCodeModeExecBeforeHookMetadataForToolKind({
        toolKind: args.toolKind,
        params: policyAdjustedParams,
      }) ?? toolIdentity;
    const policyAdjustedToolContext = buildToolContext(policyAdjustedToolIdentity);
    const policyAdjustedDerivedToolParams =
      trustedPolicyResult?.params && isPlainObject(policyAdjustedParams)
        ? await deriveToolParams(toolName, policyAdjustedParams, deriveOptions)
        : derivedToolParams;
    const approvedParamsSnapshot =
      trustedApprovalBoundary && hasBeforeToolCallHooks
        ? cloneHookIsolationValue("before_tool_call", policyAdjustedParams)
        : undefined;
    let finalParams = approvedParamsSnapshot ?? policyAdjustedParams;
    let finalApprovalResolution = trustedApprovalResolution;
    let ownerDecisionMarked = false;
    if (hasBeforeToolCallHooks) {
      const hookParamsValue = trustedApprovalBoundary
        ? cloneHookIsolationValue("before_tool_call", approvedParamsSnapshot)
        : policyAdjustedParams;
      const hookEventParams = isPlainObject(hookParamsValue) ? hookParamsValue : {};
      const callerIdentity = getGatewayToolCallerIdentity();
      const run = nativeRun ?? callerIdentity?.operationalRunInstance;
      if (policyAdjustedToolContext.requester?.senderIsOwner && hasMixedCliInput(run)) {
        const { senderIsOwner: _opener, ...requester } = policyAdjustedToolContext.requester;
        policyAdjustedToolContext.requester = requester;
      }
      const receipt =
        callerIdentity?.executionIdentityToken && callerIdentity.receiptAuthority
          ? {
              token: callerIdentity.executionIdentityToken,
              assertAuthority: callerIdentity.receiptAuthority,
              markOwnerDecision: () => {
                ownerDecisionMarked = true;
              },
            }
          : undefined;
      const hookResult = await hookRunner.runBeforeToolCall(
        {
          toolName,
          params: hookEventParams,
          ...policyAdjustedToolIdentity,
          ...(args.ctx?.runId && { runId: args.ctx.runId }),
          ...(args.toolCallId && { toolCallId: args.toolCallId }),
          ...(args.attemptId && { attemptId: args.attemptId }),
          ...(policyAdjustedDerivedToolParams.derivedPaths
            ? { derivedPaths: policyAdjustedDerivedToolParams.derivedPaths }
            : {}),
        },
        policyAdjustedToolContext,
        receipt,
      );

      if (hookResult?.block) {
        return {
          blocked: true,
          kind: "veto",
          deniedReason: "plugin-before-tool-call",
          reason: hookResult.blockReason || "Tool call blocked by plugin hook",
          params: policyAdjustedParams,
        };
      }

      const rawHookCandidateParams =
        hookResult?.params === undefined
          ? isPlainObject(hookParamsValue)
            ? hookEventParams
            : approvedParamsSnapshot
          : mergeParamsWithApprovalOverrides(hookEventParams, hookResult.params);
      const hookCandidateParams =
        hookResult?.params === undefined
          ? rawHookCandidateParams
          : reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: args.toolKind },
              originalParams: hookEventParams,
              hookParams: hookEventParams,
              adjustedParams: rawHookCandidateParams,
            });
      if (
        !hookResult?.requireApproval &&
        trustedApprovalBoundary &&
        !isDeepStrictEqual(approvedParamsSnapshot, hookCandidateParams)
      ) {
        return {
          blocked: true,
          kind: "failure",
          disposition: "blocked",
          deniedReason: "plugin-approval",
          reason: "Tool call parameters changed after trusted approval",
          params: approvedParamsSnapshot,
        };
      }

      let postHookCandidateParams =
        !trustedApprovalBoundary && hookResult?.params
          ? reconcileCodeModeExecBeforeHookParams({
              owner: { toolKind: args.toolKind },
              originalParams: policyAdjustedParams,
              hookParams: policyAdjustedParams,
              adjustedParams: mergeParamsWithApprovalOverrides(finalParams, hookResult.params),
            })
          : hookCandidateParams;
      const hookMutatedParams =
        hookResult?.params !== undefined &&
        !isDeepStrictEqual(
          trustedApprovalBoundary ? approvedParamsSnapshot : policyAdjustedParams,
          postHookCandidateParams,
        );
      const evaluatePostHookCandidate = async (
        candidate: unknown,
        ordinaryInput?: { snapshot: unknown },
      ): Promise<HookOutcome> => {
        const reEvalNormalizedParams = isPlainObject(candidate) ? candidate : {};
        const reEvalToolIdentity =
          getCodeModeExecBeforeHookMetadataForToolKind({
            toolKind: args.toolKind,
            params: reEvalNormalizedParams,
          }) ?? policyAdjustedToolIdentity;
        const reEvalDerivedToolParams = await deriveToolParams(
          toolName,
          reEvalNormalizedParams,
          deriveOptions,
        );
        const postHookTrustedPolicyResult = await evaluateTrustedPolicies(
          reEvalNormalizedParams,
          reEvalToolIdentity,
          reEvalDerivedToolParams.derivedPaths,
          args.toolKind === "code_mode_exec" &&
            readNonBlankString(reEvalNormalizedParams.code) === undefined &&
            readNonBlankString(reEvalNormalizedParams.command) === undefined,
        );
        if (postHookTrustedPolicyResult?.block) {
          const outcome: HookOutcome = {
            blocked: true,
            kind: "veto",
            deniedReason: "plugin-before-tool-call",
            reason:
              postHookTrustedPolicyResult.blockReason ||
              "Tool call blocked by trusted plugin policy",
            params: candidate,
          };
          markPrivateDecision(outcome, "genericDecision");
          return outcome;
        }
        if (postHookTrustedPolicyResult?.requireApproval) {
          const approval = await resolveBeforeToolCallApprovalOutcome({
            result: postHookTrustedPolicyResult,
            ordinaryInput,
            approvalMode: args.approvalMode,
            fixedInput,
            nativeRefusal,
            toolName,
            ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
            ...(args.ctx ? { ctx: args.ctx } : {}),
            signal: args.signal,
            baseParams: candidate,
          });
          if (approval) {
            return approval;
          }
        }
        return { blocked: false, params: postHookTrustedPolicyResult?.params ?? candidate };
      };
      const didReEvaluateTrustedPolicies = shouldRunTrustedPolicies && hookMutatedParams;
      if (didReEvaluateTrustedPolicies) {
        const ordinary = hookResult?.requireApproval;
        let snapshot: unknown;
        let outcome: HookOutcome;
        try {
          if (ordinary) {
            snapshot = cloneHookIsolationValue("before_tool_call", postHookCandidateParams);
          }
          outcome = await evaluatePostHookCandidate(
            postHookCandidateParams,
            ordinary ? { snapshot } : undefined,
          );
        } catch (err) {
          if (ordinary) {
            cancelPendingToolApproval(ordinary);
          }
          throw err;
        }
        if (outcome.blocked) {
          if (ordinary) {
            cancelPendingToolApproval(ordinary);
          }
          return outcome;
        }
        if (outcome.deferredApproval) {
          if (ordinary) {
            attachOrdinaryApproval(outcome.deferredApproval, ordinary, snapshot);
          }
          return outcome;
        }
        if (ordinary && !isDeepStrictEqual(snapshot, outcome.params)) {
          cancelPendingToolApproval(ordinary);
          return {
            blocked: true,
            kind: "failure",
            disposition: "blocked",
            deniedReason: "plugin-approval",
            reason: "Tool parameters changed after ordinary approval request",
            params: snapshot,
          };
        }
        postHookCandidateParams = outcome.params;
        finalApprovalResolution = outcome.approvalResolution ?? finalApprovalResolution;
      }

      if (hookResult?.requireApproval) {
        const usePrecomputedCandidate = trustedApprovalBoundary || didReEvaluateTrustedPolicies;
        const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
          result: usePrecomputedCandidate ? { ...hookResult, params: undefined } : hookResult,
          approvalMode: args.approvalMode,
          fixedInput,
          nativeRefusal,
          toolName,
          ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
          ...(args.ctx ? { ctx: args.ctx } : {}),
          signal: args.signal,
          baseParams: usePrecomputedCandidate ? postHookCandidateParams : policyAdjustedParams,
        });
        if (approvalOutcome) {
          if (approvalOutcome.blocked) {
            return approvalOutcome;
          }
          if (approvalOutcome.deferredApproval) {
            return approvalOutcome;
          }
          finalParams = approvalOutcome.params;
          finalApprovalResolution = approvalOutcome.approvalResolution ?? finalApprovalResolution;
        }
      } else if (!trustedApprovalBoundary && hookResult?.params) {
        finalParams = postHookCandidateParams;
      }
    }
    const allowed: HookOutcome = {
      blocked: false as const,
      params: finalParams,
    };
    if (ownerDecisionMarked || finalApprovalResolution) {
      markPrivateDecision(allowed, "ownerDecision");
    }
    if (finalApprovalResolution) {
      allowed.approvalResolution = finalApprovalResolution;
    }
    return allowed;
  } catch (err) {
    const toolCallId = args.toolCallId ? ` toolCallId=${args.toolCallId}` : "";
    const cause = unwrapErrorCause(err);
    log.error(`before_tool_call hook failed: tool=${toolName}${toolCallId} error=${String(cause)}`);
    return {
      blocked: true,
      kind: "failure",
      deniedReason: "plugin-before-tool-call",
      disposition: resolveToolErrorDiagnostic(cause, args.signal).terminalReason,
      reason: BEFORE_TOOL_CALL_HOOK_FAILURE_REASON,
      params,
    };
  }
}
