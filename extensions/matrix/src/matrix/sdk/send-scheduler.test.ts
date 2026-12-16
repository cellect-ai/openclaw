import { EventType } from "matrix-js-sdk/lib/@types/event.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { describe, expect, it } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { MatrixSendScheduler } from "./send-scheduler.js";

function makeMessageEvent(id: string, roomId: string): MatrixEvent {
  return {
    getId: () => id,
    getType: () => EventType.RoomMessage,
    getRoomId: () => roomId,
    hasAssociation: () => false,
    setStatus: () => {},
  } as unknown as MatrixEvent;
}

describe("MatrixSendScheduler", () => {
  it("dispatches sends across different rooms concurrently while preserving FIFO order within each room", async () => {
    const scheduler = new MatrixSendScheduler(() => false);
    const roomAFirst = createDeferred<{ event_id: string }>();
    const started: string[] = [];
    const finished: string[] = [];

    scheduler.setProcessFunction(async (event) => {
      const id = event.getId() ?? "unknown";
      started.push(id);
      if (id === "a1") {
        const result = await roomAFirst.promise;
        finished.push(id);
        return result;
      }
      finished.push(id);
      return { event_id: `$${id}` };
    });

    const pA1 = scheduler.queueEvent(makeMessageEvent("a1", "!roomA:example.test"));
    const pA2 = scheduler.queueEvent(makeMessageEvent("a2", "!roomA:example.test"));
    const pB1 = scheduler.queueEvent(makeMessageEvent("b1", "!roomB:example.test"));

    // Room B completes immediately without waiting for Room A's stalled send.
    await expect(pB1).resolves.toEqual({ event_id: "$b1" });
    expect(started).toEqual(["a1", "b1"]);
    expect(finished).toEqual(["b1"]);

    // Room A's second event stayed queued behind a1 until a1 settled.
    roomAFirst.resolve({ event_id: "$a1" });
    await expect(pA1).resolves.toEqual({ event_id: "$a1" });
    await expect(pA2).resolves.toEqual({ event_id: "$a2" });
    expect(started).toEqual(["a1", "b1", "a2"]);
    expect(finished).toEqual(["b1", "a1", "a2"]);
  });
});
