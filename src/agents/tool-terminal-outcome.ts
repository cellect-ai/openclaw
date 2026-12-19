import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { buildPluginToolMetadataKey } from "../plugins/tool-metadata.js";
import {
  consumeDispatchedTargetForToolCall,
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import { projectPluginMessageDeliveryFact } from "./embedded-agent-message-delivery.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { resolveCoreToolFacts } from "./tool-catalog.js";
import {
  isToolCallDispatcherName,
  stripOpenClawMcpToolPrefix,
  unwrapToolCallForDisplay,
} from "./tool-display-call.js";
import {
  buildToolEffectReceipt,
  consumeToolReadReceipt,
  isMissingCatalogTarget,
  readToolEffectReceipt,
} from "./tool-effect-receipt.js";
import type { ToolErrorSummary } from "./tool-error-summary.js";
import { buildToolMutationState, isReplaySafeToolCall } from "./tool-mutation.js";
import { normalizeToolPolicyName } from "./tool-policy-shared.js";
import { readToolResultDetails } from "./tool-result-error.js";
import { TOOL_DESCRIBE_RAW_TOOL_NAME, TOOL_SEARCH_RAW_TOOL_NAME } from "./tool-search-protocol.js";
import { readToolSearchCallArgs } from "./tool-search-request.js";

const knowledgeRememberOwner = buildPluginToolMetadataKey("knowledge", "knowledge_remember");

function isToolDiscovery(toolName: string): boolean {
  const name = normalizeToolPolicyName(stripOpenClawMcpToolPrefix(toolName));
  return name === TOOL_SEARCH_RAW_TOOL_NAME || name === TOOL_DESCRIBE_RAW_TOOL_NAME;
}

function readTimeoutDiagnostic(result: unknown): ToolErrorSummary["terminalDiagnostic"] {
  const details = readToolResultDetails(result);
  const timeoutMs = details?.timeoutMs;
  if (
    details?.timedOut !== true ||
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return undefined;
  }
  return {
    kind: "timeout",
    timeoutMs,
    ...(details.partial === true && Array.isArray(details.results) && details.results.length > 0
      ? { partialResults: details.results.length }
      : {}),
  };
}

function resolveDispatchedCoreToolName(
  dispatchedTool: Record<string, unknown> | undefined,
): string | undefined {
  if (!dispatchedTool) {
    return undefined;
  }
  const source = typeof dispatchedTool.source === "string" ? dispatchedTool.source : undefined;
  if (source !== undefined && source !== "openclaw") {
    return undefined;
  }
  const id = typeof dispatchedTool.id === "string" ? dispatchedTool.id.trim() : "";
  if (id) {
    return id.startsWith("openclaw:core:")
      ? id.slice("openclaw:core:".length) || undefined
      : undefined;
  }
  if (
    source === "openclaw" &&
    typeof dispatchedTool.name === "string" &&
    dispatchedTool.name.trim()
  ) {
    return dispatchedTool.name.trim();
  }
  return undefined;
}

function isBlindReplayCoreTool(toolName: string): boolean {
  return resolveCoreToolFacts(normalizeLowercaseStringOrEmpty(toolName))?.replay === "blind";
}

function isCatalogReadOnlyFailureRecoverable(toolName: string, args: unknown): boolean {
  return isReplaySafeToolCall(toolName, args) || isBlindReplayCoreTool(toolName);
}

function readDispatchedCall(
  args: unknown,
): { ok: true; id: string; input: unknown } | { ok: false } {
  try {
    const call = readToolSearchCallArgs(args);
    return { ok: true, id: call.id, input: call.input };
  } catch {
    return { ok: false };
  }
}

export function createToolTerminalObserver(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  let lastToolError: ToolErrorSummary | undefined;
  let failedDispatchTarget: string | undefined;
  let failedReadOnlyRecoverable = false;
  let pendingCatalogMiss: ToolErrorSummary | undefined;
  const unresolvedPublications = new Map<string, ToolErrorSummary>();

  return (observation) => {
    const effectReceipt = readToolEffectReceipt(observation.result);
    const trackedExecutionStarted = observation.toolCallId
      ? consumeTrackedToolExecutionStarted(observation.toolCallId, runId)
      : undefined;
    const trackedArguments = observation.toolCallId
      ? peekAdjustedParamsForToolCall(observation.toolCallId, runId)
      : undefined;
    const executionPrevented = observation.toolCallId
      ? peekPreExecutionBlockedToolCall(observation.toolCallId, runId)
      : false;
    const executionStarted =
      (trackedExecutionStarted ?? observation.executionStarted ?? true) &&
      !executionPrevented &&
      effectReceipt?.state !== "not_started";
    const executedArguments = asRecord(trackedArguments) ?? asRecord(observation.arguments);
    const mutation = observation.ownerMutation
      ? buildToolMutationState(observation.toolName, executedArguments, {
          ownerKey: observation.ownerMutation.ownerKey,
        })
      : (observation.nativeMutation ??
        buildToolMutationState(observation.toolName, executedArguments));
    const readCompleted =
      observation.toolCallId !== undefined &&
      consumeToolReadReceipt(observation.result, {
        runId,
        toolName: observation.toolName,
        toolCallId: observation.toolCallId,
        arguments: executedArguments,
      }) &&
      executionStarted &&
      observation.outcome === "success" &&
      !mutation.mutatingAction;
    const replaySafe = readCompleted || (observation.replaySafe ?? mutation.replaySafe);
    const details = readToolResultDetails(observation.result);
    const preservesFailure =
      (!executionStarted && details?.status === "skipped" && details.deniedReason === "steering") ||
      (observation.outcome !== "failure" &&
        observation.toolName === "message" &&
        projectPluginMessageDeliveryFact(observation.result)?.status === "suppressed");
    const isDispatch = isToolCallDispatcherName(observation.toolName);
    const trackedDispatchedTarget =
      isDispatch && observation.toolCallId
        ? consumeDispatchedTargetForToolCall(observation.toolCallId, runId)
        : undefined;
    const dispatchedTool = isDispatch
      ? (asRecord(details?.tool) ?? trackedDispatchedTarget)
      : undefined;
    const dispatchedToolId = dispatchedTool?.id;
    const dispatchedSideEffectPluginId =
      details?.sideEffectPluginId ?? trackedDispatchedTarget?.sideEffectPluginId;
    const isKnowledgeRemember = isDispatch
      ? dispatchedSideEffectPluginId === "knowledge" &&
        typeof dispatchedTool?.name === "string" &&
        normalizeToolPolicyName(dispatchedTool.name) === "knowledge_remember"
      : observation.ownerMutation?.ownerKey === knowledgeRememberOwner;
    const targetResult = isDispatch ? asRecord(details?.result) : observation.result;
    const receipt = isKnowledgeRemember
      ? asRecord(readToolResultDetails(targetResult)?.receipt)
      : undefined;
    const requestId = typeof receipt?.requestId === "string" ? receipt.requestId : undefined;
    if (!preservesFailure && observation.outcome === "success" && executionStarted) {
      if (requestId && (receipt?.state === undefined || receipt.state === "published")) {
        unresolvedPublications.delete(requestId);
      }
      if (pendingCatalogMiss && !isToolDiscovery(observation.toolName)) {
        pendingCatalogMiss = undefined;
      }
    }
    if (!preservesFailure && observation.outcome === "failure") {
      const dispatchedCoreToolName = isDispatch
        ? resolveDispatchedCoreToolName(dispatchedTool)
        : undefined;
      const dispatchedCall =
        isDispatch && dispatchedCoreToolName && trackedDispatchedTarget === undefined
          ? readDispatchedCall(executedArguments)
          : undefined;
      const hasDispatchedInput =
        trackedDispatchedTarget !== undefined || dispatchedCall?.ok === true;
      const dispatchedInput =
        trackedDispatchedTarget !== undefined
          ? trackedDispatchedTarget.input
          : dispatchedCall?.ok === true
            ? dispatchedCall.input
            : undefined;
      const dispatchedTargetMutating =
        isDispatch && dispatchedCoreToolName
          ? Boolean(dispatchedSideEffectPluginId) ||
            (hasDispatchedInput &&
              buildToolMutationState(dispatchedCoreToolName, dispatchedInput).mutatingAction)
          : false;
      const mutatingAction =
        executionStarted && (mutation.mutatingAction || dispatchedTargetMutating);
      const dispatchedRecoverable =
        Boolean(dispatchedCoreToolName) &&
        !dispatchedSideEffectPluginId &&
        (hasDispatchedInput
          ? isCatalogReadOnlyFailureRecoverable(dispatchedCoreToolName!, dispatchedInput)
          : isBlindReplayCoreTool(dispatchedCoreToolName!));
      const readOnlyRecoverable = isDispatch
        ? dispatchedRecoverable
        : !dispatchedSideEffectPluginId &&
          isCatalogReadOnlyFailureRecoverable(observation.toolName, executedArguments);
      const terminalDiagnostic =
        observation.failure?.terminalDiagnostic ??
        (executionStarted ? readTimeoutDiagnostic(observation.result) : undefined);
      const dispatchedToolName = isDispatch
        ? unwrapToolCallForDisplay({ name: observation.toolName, args: executedArguments }).name
        : undefined;
      const conflicted = executionStarted && receipt?.state === "conflict" ? requestId : undefined;
      const conflictMessage =
        isDispatch && conflicted
          ? extractToolErrorMessage({ content: asRecord(targetResult)?.content })
          : undefined;
      const failure: ToolErrorSummary = {
        toolName: observation.toolName,
        ...(dispatchedToolName && dispatchedToolName !== observation.toolName
          ? { dispatchedToolName }
          : {}),
        ...(observation.meta ? { meta: observation.meta } : {}),
        ...observation.failure,
        ...(conflictMessage ? { error: conflictMessage } : {}),
        ...(conflicted
          ? {
              errorCode: "knowledge_publication_conflict",
              meta: conflicted,
              ...(isDispatch ? { dispatchedToolName: "knowledge_remember" } : {}),
            }
          : {}),
        ...(terminalDiagnostic ? { terminalDiagnostic } : {}),
        executionStarted,
        mutatingAction,
      };
      if (conflicted) {
        unresolvedPublications.set(conflicted, failure);
      } else if (isDispatch && isMissingCatalogTarget(observation.result)) {
        pendingCatalogMiss = failure;
      } else {
        lastToolError = failure;
        failedDispatchTarget = typeof dispatchedToolId === "string" ? dispatchedToolId : undefined;
        failedReadOnlyRecoverable = readOnlyRecoverable;
      }
    } else if (
      !preservesFailure &&
      lastToolError &&
      (lastToolError.unknownTool
        ? executionStarted
        : lastToolError.executionStarted &&
            !lastToolError.mutatingAction &&
            failedReadOnlyRecoverable
          ? executionStarted
          : isToolCallDispatcherName(lastToolError.toolName)
            ? isDispatch &&
              (failedDispatchTarget === undefined || dispatchedToolId === failedDispatchTarget)
            : normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
              normalizeLowercaseStringOrEmpty(observation.toolName))
    ) {
      lastToolError = undefined;
      failedReadOnlyRecoverable = false;
    }

    const unresolved =
      unresolvedPublications.values().next().value ?? lastToolError ?? pendingCatalogMiss;
    return {
      ...(unresolved ? { lastToolError: unresolved } : {}),
      executionStarted,
      ...(executedArguments ? { executedArguments } : {}),
      sideEffectEvidence: executionStarted && !replaySafe,
      effectReceipt:
        effectReceipt ??
        buildToolEffectReceipt({
          executionStarted,
          mutatingAction: mutation.mutatingAction,
          replaySafe,
          outcome: observation.outcome,
        }),
    };
  };
}
