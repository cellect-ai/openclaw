import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import { markMatrixLetMeKnowAnswer, resetMatrixLetMeKnowRunsForTest } from "../let-me-know-runs.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixRoomMessageEvent,
} from "./handler.test-helpers.js";

const roomId = "!room:example.org";
const MARK = { version: 1, triggerEventId: "$ask" };

function message(eventId: string, letMeKnow: boolean) {
  return createMatrixRoomMessageEvent({
    eventId,
    sender: "@person:example.org",
    content: {
      msgtype: "m.text",
      body: "Call me back when you have the answer.",
      ...(letMeKnow ? { "ai.cellect.let_me_know": { version: 1 } } : {}),
    } as Parameters<typeof createMatrixRoomMessageEvent>[0]["content"],
  });
}

/** Runs the Matrix turn and starts its agent run the way core does, also for a queued follow-up. */
async function startRun(eventId: string, letMeKnow: boolean, runId: string) {
  const { handler } = createMatrixHandlerTestHarness({
    isDirectMessage: false,
    roomsConfig: { [roomId]: { requireMention: false } },
    getMemberDisplayName: async () => "sender",
    dispatchInboundMessage: vi.fn(async (args: { replyOptions?: GetReplyOptions }) => {
      args.replyOptions?.onPreparedAgentRunStart?.({ runId, transcriptStart: null });
      return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
    }),
  });
  await handler(roomId, message(eventId, letMeKnow));
}

function routed(runId: string, kind: "final" | "block" = "final", to = `room:${roomId}`) {
  return markMatrixLetMeKnowAnswer(
    { kind, runId, channel: "matrix", payload: { text: "The files are still outstanding." } },
    { channelId: "matrix", conversationId: to, runId },
  );
}

describe("Matrix let-me-know answer on a queued follow-up", () => {
  beforeEach(() => {
    installMatrixMonitorTestRuntime();
    resetMatrixLetMeKnowRunsForTest();
  });

  it("marks the routed final reply of the run that answers the flagged message", async () => {
    await startRun("$ask", true, "followup-run");

    expect(routed("followup-run")?.payload?.channelData).toEqual({
      matrix: { extraContent: { "ai.cellect.let_me_know_answer": MARK } },
    });
  });

  it("keeps the reply's own Matrix content", async () => {
    await startRun("$ask", true, "followup-run");

    const marked = markMatrixLetMeKnowAnswer(
      {
        kind: "final",
        runId: "followup-run",
        payload: {
          text: "Done.",
          channelData: { matrix: { extraContent: { "com.openclaw.stream_phase": "answer" } } },
        },
      },
      { channelId: "matrix", conversationId: roomId, runId: "followup-run" },
    );

    expect(marked?.payload?.channelData?.matrix).toEqual({
      extraContent: {
        "com.openclaw.stream_phase": "answer",
        "ai.cellect.let_me_know_answer": MARK,
      },
    });
  });

  it("leaves other runs, non-final parts, other rooms and other channels unmarked", async () => {
    await startRun("$ask", true, "followup-run");
    await startRun("$plain", false, "plain-run");

    expect(routed("plain-run")).toBeUndefined();
    expect(routed("voice-run")).toBeUndefined();
    expect(routed("followup-run", "block")).toBeUndefined();
    expect(routed("followup-run", "final", "room:!other:example.org")).toBeUndefined();
    expect(
      markMatrixLetMeKnowAnswer(
        { kind: "final", runId: "followup-run", payload: { text: "x" } },
        { channelId: "slack", conversationId: `room:${roomId}`, runId: "followup-run" },
      ),
    ).toBeUndefined();
  });
});
