import { describe, expect, it } from "vitest";
import { MATRIX_OPENUI_CONTENT_KEY } from "../send/openui.js";
import {
  createRecentOpenUICardTracker,
  isDuplicateOfRecentOpenUICard,
  recordSelfSentOpenUICard,
} from "./openui-card-dedupe.js";

function sampleCardContent(threadId?: string): Record<string, unknown> {
  return {
    msgtype: "m.text",
    body: "May I share the call transcript with everyone in this conversation? The recording comes from your private email.",
    ...(threadId
      ? {
          "m.relates_to": {
            rel_type: "m.thread",
            event_id: threadId,
          },
        }
      : {}),
    [MATRIX_OPENUI_CONTENT_KEY]: {
      version: 1,
      placement: "inline",
      program: 'root = View("Call transcript privacy", [...])',
      document: {
        title: "Call transcript privacy",
        sections: [
          {
            type: "paragraph",
            text: "The recording comes from your private email. Please confirm where you want its transcript shared.",
          },
          {
            type: "choices",
            question: "May I share the transcript with everyone here?",
            options: [
              "Share the transcript in this conversation",
              "Keep it private; do not post here",
            ],
          },
        ],
      },
    },
  };
}

describe("openui-card-dedupe", () => {
  it("suppresses a duplicate plain-text question emitted in the same turn right after an OpenUI card", () => {
    const tracker = createRecentOpenUICardTracker();
    const roomId = "!0BlcCrMXlaDRxy8eyx:matrix.cellect.ai";
    const threadId = "$WQ1hghOZNRUQTxPbkcJWOMGuV7xFzFUEipQLUblIgXQ";
    const turnStartedAtMs = 1_797_029_280_000;

    expect(
      recordSelfSentOpenUICard(tracker, {
        roomId,
        content: sampleCardContent(threadId),
        nowMs: turnStartedAtMs + 51_000,
      }),
    ).toBe(true);

    expect(
      isDuplicateOfRecentOpenUICard(tracker, {
        roomId,
        threadId,
        turnStartedAtMs,
        nowMs: turnStartedAtMs + 53_000,
        text: "May I share the transcript with everyone in this conversation? The recording comes from your private email.",
      }),
    ).toBe(true);
  });

  it("allows genuinely distinct follow-up replies, other threads, or stale prior-turn cards", () => {
    const tracker = createRecentOpenUICardTracker();
    const roomId = "!room:matrix.cellect.ai";
    const threadId = "$root-1";
    const t0 = 1_797_029_280_000;

    recordSelfSentOpenUICard(tracker, {
      roomId,
      content: sampleCardContent(threadId),
      nowMs: t0 + 10_000,
    });

    // Different substance
    expect(
      isDuplicateOfRecentOpenUICard(tracker, {
        roomId,
        threadId,
        turnStartedAtMs: t0,
        nowMs: t0 + 12_000,
        text: "I also uploaded the MP4 to the 66-68 Wayne data room under Meetings.",
      }),
    ).toBe(false);

    // Different thread
    expect(
      isDuplicateOfRecentOpenUICard(tracker, {
        roomId,
        threadId: "$root-2",
        turnStartedAtMs: t0,
        nowMs: t0 + 12_000,
        text: "May I share the transcript with everyone in this conversation? The recording comes from your private email.",
      }),
    ).toBe(false);

    // Card from a previous turn
    expect(
      isDuplicateOfRecentOpenUICard(tracker, {
        roomId,
        threadId,
        turnStartedAtMs: t0 + 30_000,
        nowMs: t0 + 35_000,
        text: "May I share the transcript with everyone in this conversation? The recording comes from your private email.",
      }),
    ).toBe(false);
  });

  it("ignores non-OpenUI bot events and does not suppress short ambiguous words", () => {
    const tracker = createRecentOpenUICardTracker();
    expect(
      recordSelfSentOpenUICard(tracker, {
        roomId: "!room:matrix.cellect.ai",
        content: { msgtype: "m.text", body: "Plain message" },
      }),
    ).toBe(false);

    recordSelfSentOpenUICard(tracker, {
      roomId: "!room:matrix.cellect.ai",
      content: sampleCardContent("$root-1"),
      nowMs: 1_000_000,
    });
    expect(
      isDuplicateOfRecentOpenUICard(tracker, {
        roomId: "!room:matrix.cellect.ai",
        threadId: "$root-1",
        turnStartedAtMs: 999_000,
        nowMs: 1_001_000,
        text: "Share",
      }),
    ).toBe(false);
  });
});
