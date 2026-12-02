import type {
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyPayloadSendingEvent,
  PluginHookReplyPayloadSendingResult,
} from "openclaw/plugin-sdk/core";

const MATRIX_LET_ME_KNOW_ANSWER_CONTENT_KEY = "ai.cellect.let_me_know_answer";
// Fi holds a let-me-know request for two hours; a run never answers after that.
const RUN_TTL_MS = 2 * 60 * 60 * 1000;
const RUN_CAP = 256;

type LetMeKnowRun = { roomId: string; triggerEventId: string; expiresAt: number };
const runs = new Map<string, LetMeKnowRun>();

/**
 * A flagged turn's run, including the run that later answers it from the
 * follow-up queue. Its final reply may then reach Matrix through the routed
 * outbound path instead of the turn's own reply dispatcher.
 */
export function noteMatrixLetMeKnowRun(
  runId: string,
  roomId: string,
  triggerEventId: string,
  now = Date.now(),
): void {
  for (const [id, run] of runs) {
    if (run.expiresAt <= now) {
      runs.delete(id);
    }
  }
  runs.delete(runId);
  runs.set(runId, { roomId, triggerEventId, expiresAt: now + RUN_TTL_MS });
  while (runs.size > RUN_CAP) {
    runs.delete(runs.keys().next().value!);
  }
}

/** Marks a final Matrix reply of a flagged run with the trigger it answers. */
export function markMatrixLetMeKnowAnswer(
  event: Pick<PluginHookReplyPayloadSendingEvent, "kind" | "runId" | "payload" | "channel">,
  context: Pick<PluginHookReplyPayloadSendingContext, "channelId" | "conversationId" | "runId">,
  now = Date.now(),
): PluginHookReplyPayloadSendingResult | undefined {
  const runId = event.runId ?? context.runId;
  if (event.kind !== "final" || context.channelId !== "matrix" || !runId) {
    return undefined;
  }
  const run = runs.get(runId);
  if (!run || run.expiresAt <= now) {
    return undefined;
  }
  const target = context.conversationId?.replace(/^room:/u, "");
  if (target !== run.roomId) {
    return undefined;
  }
  const matrix = event.payload.channelData?.matrix as
    | { extraContent?: Record<string, unknown> }
    | undefined;
  return {
    payload: {
      ...event.payload,
      channelData: {
        ...event.payload.channelData,
        matrix: {
          ...matrix,
          extraContent: {
            ...matrix?.extraContent,
            [MATRIX_LET_ME_KNOW_ANSWER_CONTENT_KEY]: {
              version: 1,
              triggerEventId: run.triggerEventId,
            },
          },
        },
      },
    },
  };
}

export function resetMatrixLetMeKnowRunsForTest(): void {
  runs.clear();
}
