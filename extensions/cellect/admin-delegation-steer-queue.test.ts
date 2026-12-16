import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CROSS, fiToken } from "./admin-delegation-cross-channel.test-support.js";
import {
  AUTHORIZE_URL,
  fetchMock,
  installDelegationFixtures,
  minted,
  plugin,
  SANDBOXED,
  THREAD,
  thread,
  TOKEN,
} from "./admin-delegation.test-helpers.js";

installDelegationFixtures();

describe("multi-user steerGate queueing preserves per-turn proofs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["received-first", "steer-first"] as const)(
    "does not taint queued multi-user turns when two different users queue behind an active run (%s)",
    async (order) => {
      vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ adminprod: "prod" }));
      const userB = "@userb:matrix.example";
      const userC = "@userc:matrix.example";
      const tokenB = fiToken("userb@example.com", "b-sub");
      const tokenC = fiToken("userc@example.com", "c-sub");
      fetchMock.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url === AUTHORIZE_URL) {
          return new Response(
            JSON.stringify({ ok: true, agentId: "cellect-fi-admin", orgId: "org-a" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const body = JSON.parse(init?.body ?? "{}") as { requesterMatrixUserId?: string };
        if (body.requesterMatrixUserId === userB) {
          return minted({ token: tokenB }, { email: "userb@example.com" });
        }
        if (body.requesterMatrixUserId === userC) {
          return minted({ token: tokenC }, { email: "userc@example.com" });
        }
        return minted({ token: TOKEN });
      });

      const turn = plugin(CROSS, SANDBOXED, true);
      const turnA = thread("@admin:matrix.example", "$eA");
      const turnB = thread(userB, "$eB");
      const turnC = thread(userC, "$eC");

      await turn.arrive(turnA.arrive);
      await turn.start({ ...turnA.start, runId: "run-A" });
      expect(
        (await turn.exec({ ...turnA.exec, runId: "run-A" }))?.params.env?.FI_DELEGATED_USER_TOKEN,
      ).toBe(TOKEN);

      // Both User B and User C send messages while run-A is active; steerGate queues both.
      const msgB = {
        channel: "matrix",
        senderId: userB,
        sessionKey: THREAD,
        messageId: "$eB",
        accountId: "adminprod",
        conversationId: "!room:matrix.example",
      };
      const msgC = {
        channel: "matrix",
        senderId: userC,
        sessionKey: THREAD,
        messageId: "$eC",
        accountId: "adminprod",
        conversationId: "!room:matrix.example",
      };
      if (order === "received-first") {
        await turn.inject(msgB);
        expect(await turn.steer(msgB)).toEqual({ handled: true });
        await turn.inject(msgC);
        expect(await turn.steer(msgC)).toEqual({ handled: true });
      } else {
        expect(await turn.steer(msgB)).toEqual({ handled: true });
        await turn.inject(msgB);
        expect(await turn.steer(msgC)).toEqual({ handled: true });
        await turn.inject(msgC);
      }

      // run-A retains its proof throughout.
      expect(
        (await turn.exec({ ...turnA.exec, runId: "run-A" }))?.params.env?.FI_DELEGATED_USER_TOKEN,
      ).toBe(TOKEN);
      await turn.settle("run-A");
      // Expire command custody without clearing session arrivals.
      vi.advanceTimersByTime(10 * 60 * 1000 + 1);

      // Host dequeues User B's turn: admitted on B's own proof despite C also having been queued.
      await turn.arrive(turnB.arrive);
      await turn.start({ ...turnB.start, runId: "run-B" });
      expect(
        (await turn.exec({ ...turnB.exec, runId: "run-B" }))?.params.env?.FI_DELEGATED_USER_TOKEN,
      ).toBe(tokenB);
      await turn.settle("run-B");
      vi.advanceTimersByTime(10 * 60 * 1000 + 1);

      // Host dequeues User C's turn: admitted on C's own proof.
      await turn.arrive(turnC.arrive);
      await turn.start({ ...turnC.start, runId: "run-C" });
      expect(
        (await turn.exec({ ...turnC.exec, runId: "run-C" }))?.params.env?.FI_DELEGATED_USER_TOKEN,
      ).toBe(tokenC);
    },
  );
});
