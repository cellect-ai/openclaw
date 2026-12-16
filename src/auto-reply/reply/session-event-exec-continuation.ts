import crypto from "node:crypto";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { dispatchInboundMessageWithRoutedChannelDispatcher } from "../dispatch.js";
import type { SessionEventOptions, SessionEventTarget } from "./session-event-contract.js";
import { readSessionEventTargetRequesterContinuation } from "./session-event-target.js";

type DispatchParams = Parameters<typeof dispatchInboundMessageWithRoutedChannelDispatcher>[0];

type ContinuationOptions = {
  source: SessionEventOptions["source"];
  target: SessionEventTarget;
  assertCurrent: () => void;
  signal?: AbortSignal;
};

/**
 * Create a drop-in dispatcher wrapper for `session-event-handoff.ts` so the
 * call site keeps its original shape without re-indenting upstream options.
 */
export function createSessionEventDispatcher(
  continuation: ContinuationOptions,
): (
  params: DispatchParams,
) => ReturnType<typeof dispatchInboundMessageWithRoutedChannelDispatcher> {
  return (params) => dispatchSessionEventWithContinuation(continuation, params);
}

/**
 * Dispatch a session event, re-attaching the live in-memory original requester
 * continuation for a same-session async exec completion so downstream channel
 * entitlements can verify the original human turn without inferring a principal
 * from session history.
 */
export async function dispatchSessionEventWithContinuation(
  continuation: ContinuationOptions,
  params: DispatchParams,
) {
  const captured =
    continuation.source === "exec"
      ? readSessionEventTargetRequesterContinuation(continuation.target)
      : undefined;
  if (
    !captured ||
    !continuation.target.sessionId ||
    captured.sessionId !== continuation.target.sessionId ||
    captured.lifecycleGeneration !== continuation.target.generation ||
    !captured.requesterOwner.isCurrent()
  ) {
    return await dispatchInboundMessageWithRoutedChannelDispatcher(params);
  }
  const continuationRunId = crypto.randomUUID();
  const capability = createCronCreatorAuthorityCapability(
    continuationRunId,
    { kind: "unknown" },
    undefined,
    () => {
      try {
        continuation.assertCurrent();
        return captured.requesterOwner.isCurrent();
      } catch {
        return false;
      }
    },
    undefined,
    captured.requesterOwner,
  );
  if (!capability) {
    return await dispatchInboundMessageWithRoutedChannelDispatcher(params);
  }
  return await runWithCronCreatorAuthorityCapability(
    capability,
    () =>
      dispatchInboundMessageWithRoutedChannelDispatcher({
        ...params,
        replyOptions: {
          ...params.replyOptions,
          runId: continuationRunId,
          cronCreatorAuthorityCapability: capability,
        },
      }),
    continuation.signal,
  );
}
