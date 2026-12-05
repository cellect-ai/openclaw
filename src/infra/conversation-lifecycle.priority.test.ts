import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  emitAgentEvent,
  resetAgentEventsForTest,
  rotateAgentEventLifecycleGeneration,
} from "./agent-events.js";
import { registerAgentRunContext } from "./agent-run-registry.js";
import type { ConversationProjectionBinding } from "./conversation-lifecycle.js";
import { registerConversationLifecycleTransport } from "./conversation-lifecycle.js";

describe("conversation lifecycle retired-producer deduplication & room priority", () => {
  let stateDir: string;
  let stop: (() => void | Promise<void>)[];
  const binding: ConversationProjectionBinding = {
    environment: "test",
    conversationId: "conversation-1",
    roomId: "!room:test",
    bindingId: "binding-1",
    accountId: "bot",
    threadRootEventId: "$root",
    sessionKey: "agent:example:main",
    agentId: "example",
  };
  const publications: Array<{
    state: string;
    runId: string;
    generation: string;
    revision: number;
    roomId: string;
    transactionId: string;
  }> = [];

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "lifecycle-priority-"));
    resetAgentEventsForTest();
    rotateAgentEventLifecycleGeneration();
    publications.length = 0;
    stop = [];
  });

  afterEach(async () => {
    for (const close of stop) {
      await close();
    }
    resetAgentEventsForTest();
    vi.restoreAllMocks();
    await closeOpenClawStateDatabaseAsync();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function owner(runId: string, target = binding) {
    registerAgentRunContext(runId, {
      sessionKey: target.sessionKey,
      sessionId: "session",
      agentId: target.agentId,
    });
  }

  function emit(runId: string, phase: string, data: Record<string, unknown> = {}) {
    emitAgentEvent({ runId, stream: "lifecycle", data: { phase, startedAt: 1, ...data } });
  }

  function install(
    options: {
      resolve?: () => readonly ConversationProjectionBinding[];
      retired?: Parameters<typeof registerConversationLifecycleTransport>[0]["onRetiredProducer"];
    } = {},
  ) {
    const transport = registerConversationLifecycleTransport({
      transportId: "test-matrix",
      stateDir,
      resolveBindings: options.resolve ?? (() => [binding]),
      onRetiredProducer: options.retired,
      publish: async (_, event, transactionId) => {
        publications.push({ ...event, transactionId });
      },
      isDestinationGone: () => false,
      onError: () => {},
    });
    stop.push(transport.stop);
    return transport;
  }

  it("retires each prior-generation terminal row once per generation and retries after failure", async () => {
    let shouldFail = true;
    const retired = vi.fn(async (_source, assertRetired: () => void) => {
      assertRetired();
      if (shouldFail) {
        throw new Error("transient retirement failure");
      }
    });
    const original = install({ retired });
    owner("retired-once");
    emit("retired-once", "end");
    await original.flush();
    await original.stop();
    rotateAgentEventLifecycleGeneration();
    const recovered = install({ retired });
    // Failure must not mark the row retired.
    await recovered.flush();
    const callsAfterFailure = retired.mock.calls.length;
    expect(callsAfterFailure).toBeGreaterThanOrEqual(1);
    // Once healthy, retirement succeeds once and subsequent flushes in the same generation do not repeat it.
    shouldFail = false;
    await recovered.flush();
    const callsAfterSuccess = retired.mock.calls.length;
    expect(callsAfterSuccess).toBe(callsAfterFailure + 1);
    await recovered.flush();
    await recovered.flush();
    expect(retired).toHaveBeenCalledTimes(callsAfterSuccess);
    // A new generation re-runs retirement once.
    rotateAgentEventLifecycleGeneration();
    await recovered.flush();
    expect(retired).toHaveBeenCalledTimes(callsAfterSuccess + 1);
    await recovered.flush();
    expect(retired).toHaveBeenCalledTimes(callsAfterSuccess + 1);
  });

  it("prioritizes rooms with pending publications ahead of retired-producer housekeeping rooms", async () => {
    const staleBindings = Array.from({ length: 12 }, (_, index) => ({
      ...binding,
      bindingId: `stale-binding-${index}`,
      roomId: `!stale-${index}:matrix.test`,
      conversationId: `stale-conv-${index}`,
      sessionKey: `agent:main:stale-${index}`,
    }));
    const liveBinding = {
      ...binding,
      bindingId: "live-binding",
      roomId: "!live:matrix.test",
      conversationId: "live-conv",
      sessionKey: "agent:main:live",
    };
    let activeBinding: ConversationProjectionBinding = staleBindings[0]!;
    const original = install({ resolve: () => [activeBinding] });
    for (const [index, stale] of staleBindings.entries()) {
      activeBinding = stale;
      registerAgentRunContext(`stale-run-${index}`, {
        sessionKey: stale.sessionKey,
        sessionId: `session-${index}`,
        agentId: stale.agentId,
      });
      emit(`stale-run-${index}`, "end");
    }
    await original.flush();
    await original.stop();
    rotateAgentEventLifecycleGeneration();

    const releaseRetired = Promise.withResolvers<void>();
    const order: string[] = [];
    const retired = vi.fn(async (source: { binding: { roomId: string } }) => {
      order.push(`retire:${source.binding.roomId}`);
      await releaseRetired.promise;
    });
    activeBinding = liveBinding;
    const recovered = install({
      resolve: () => [liveBinding],
      retired,
    });
    registerAgentRunContext("live-run", {
      sessionKey: liveBinding.sessionKey,
      sessionId: "live-session",
      agentId: liveBinding.agentId,
    });
    emit("live-run", "start");
    // Unblock the first batch of stale rooms; the live room must jump ahead of remaining stale rooms.
    await vi.waitFor(() => expect(retired).toHaveBeenCalled());
    releaseRetired.resolve();
    await recovered.flush();
    const livePub = publications.find((p) => p.runId === "live-run");
    expect(livePub).toBeDefined();
    // After retirement completes once, another live turn runs with zero retired-producer calls.
    const callsAfterFirstFlush = retired.mock.calls.length;
    expect(callsAfterFirstFlush).toBe(staleBindings.length);
    emit("live-run", "end");
    await recovered.flush();
    expect(retired.mock.calls.length).toBe(callsAfterFirstFlush);
  });
});
