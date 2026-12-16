import { afterEach, describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCallbacks } from "../../../talk/provider-types.js";
import type { PreparedTalkSessionTarget } from "../session-target.types.js";
import {
  announceTalkRealtimeRelayAnswer,
  cancelTalkRealtimeRelayTurn,
  createTalkRealtimeRelaySession,
  sendTalkRealtimeRelayAudio,
  stopTalkRealtimeRelaySession,
  submitTalkRealtimeRelayToolResult,
} from "./index.js";
import {
  createIdleRelayProvider,
  createRelayContext,
  drainRelayTestSessions,
  makeRelayTransport,
} from "./index.test-support.js";
import { closeTalkRealtimeRelaySessionsForConnection } from "./session-lifecycle.js";
import { drainingRelaySessions, MAX_AUDIO_BASE64_BYTES, relaySessions } from "./state.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const activeRelaySessions = new Map<string, string>();

function fakeSessionTarget(): PreparedTalkSessionTarget {
  return {
    agentId: "main",
    sessionKey: "agent:main:main",
    canonicalKey: "agent:main:main",
    storePath: "/tmp/openclaw-relay-chaos-sessions.json",
  } as PreparedTalkSessionTarget;
}

async function startChaosRelay(connId = "conn-chaos") {
  let callbacks!: RealtimeVoiceBridgeCallbacks;
  const bridge = makeRelayTransport({
    sendUserMessage: vi.fn(),
  });
  const provider = createIdleRelayProvider((req) => {
    callbacks = req;
    return bridge;
  });
  const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
  const context = createRelayContext({
    broadcastToConnIds: vi.fn((event: string, payload: Record<string, unknown>) => {
      events.push({ event, payload });
    }),
    chatAbortControllers: new Map(),
  });
  const session = createTalkRealtimeRelaySession({
    context,
    connId,
    provider,
    providerConfig: {},
    instructions: "be concise",
    tools: [],
    controlSource: "transcript",
    sessionTarget: fakeSessionTarget(),
  });
  activeRelaySessions.set(session.relaySessionId, connId);
  await Promise.resolve();
  callbacks.onReady?.();
  return { session, bridge, callbacks, events, connId };
}

describe("talk realtime relay chaos monkey and fuzzer", () => {
  afterEach(async () => {
    await drainRelayTestSessions(activeRelaySessions);
  });

  it("rejects fuzzed audio frames without corrupting or leaking the session", async () => {
    const { session, connId } = await startChaosRelay();
    const id = session.relaySessionId;

    const badInputs = [
      { audioBase64: "!!!not-base64!!!", connId },
      { audioBase64: "A".repeat(MAX_AUDIO_BASE64_BYTES + 4), connId },
      { audioBase64: Buffer.alloc(64).toString("base64"), connId: "conn-wrong" },
    ];
    for (const bad of badInputs) {
      expect(() =>
        sendTalkRealtimeRelayAudio({
          relaySessionId: id,
          connId: bad.connId,
          audioBase64: bad.audioBase64,
        }),
      ).toThrow();
    }

    // Valid audio still works after fuzzed rejections.
    expect(() =>
      sendTalkRealtimeRelayAudio({
        relaySessionId: id,
        connId,
        audioBase64: Buffer.alloc(320).toString("base64"),
        timestamp: Number.NaN,
      }),
    ).not.toThrow();

    await stopTalkRealtimeRelaySession({ relaySessionId: id, connId });
    activeRelaySessions.delete(id);
    expect(relaySessions.has(id)).toBe(false);
    expect(drainingRelaySessions.size).toBe(0);

    // Post-close RPCs must fail cleanly without throwing unhandled rejections.
    expect(() =>
      sendTalkRealtimeRelayAudio({
        relaySessionId: id,
        connId,
        audioBase64: Buffer.alloc(320).toString("base64"),
      }),
    ).toThrow("Unknown realtime relay session");
  });

  it("rapid 8x create -> audio -> cancel -> close cycles never leak relay slots", async () => {
    for (let cycle = 0; cycle < 8; cycle += 1) {
      const { session, callbacks, connId } = await startChaosRelay("conn-rapid");
      const id = session.relaySessionId;
      sendTalkRealtimeRelayAudio({
        relaySessionId: id,
        connId,
        audioBase64: Buffer.alloc(640).toString("base64"),
      });
      callbacks.onEvent?.({
        direction: "server",
        type: "response.created",
        responseId: `resp-${cycle}`,
      });
      callbacks.onAudio(Buffer.alloc(960));
      const cancelPromise = cancelTalkRealtimeRelayTurn({
        relaySessionId: id,
        connId,
        reason: "user-interrupt",
      });
      callbacks.onResponseDone?.({ status: "cancelled", responseId: `resp-${cycle}` });
      await cancelPromise;
      await stopTalkRealtimeRelaySession({ relaySessionId: id, connId, disposition: "detach" });
      activeRelaySessions.delete(id);
      expect(relaySessions.size).toBe(0);
      expect(drainingRelaySessions.size).toBe(0);
    }
  });

  it("seeded chaos monkey: 12 seeds x 60 randomized operations leave zero leaked sessions", async () => {
    const validPcm = Buffer.alloc(640, 0x22).toString("base64");
    for (let seed = 1; seed <= 12; seed += 1) {
      const rand = mulberry32(seed * 7919);
      const { session, callbacks, connId } = await startChaosRelay(`conn-seed-${seed}`);
      const id = session.relaySessionId;
      let respSeq = 0;
      let activeRespId: string | undefined;
      const openCalls: string[] = [];
      const pendingOps: Promise<unknown>[] = [];

      for (let step = 0; step < 60; step += 1) {
        if (!relaySessions.has(id)) {
          break;
        }
        const roll = rand();
        try {
          if (roll < 0.16) {
            const r = sendTalkRealtimeRelayAudio({
              relaySessionId: id,
              connId,
              audioBase64: validPcm,
              timestamp: step * 20,
            });
            if (r) {
              pendingOps.push(r.catch(() => undefined));
            }
          } else if (roll < 0.28) {
            activeRespId = `r-${seed}-${++respSeq}`;
            callbacks.onEvent?.({
              direction: "server",
              type: "response.created",
              responseId: activeRespId,
            });
          } else if (roll < 0.4) {
            callbacks.onAudio(Buffer.alloc(960));
          } else if (roll < 0.5) {
            callbacks.onTranscript?.(
              rand() < 0.5 ? "user" : "assistant",
              `utterance ${seed}-${step}`,
              rand() < 0.5,
            );
          } else if (roll < 0.6 && activeRespId) {
            const callId = `call-${seed}-${++respSeq}`;
            openCalls.push(callId);
            callbacks.onToolCall?.({
              itemId: `item-${respSeq}`,
              callId,
              name: "openclaw_agent_consult",
              args: { question: `q-${step}` },
            });
          } else if (roll < 0.7 && openCalls.length > 0) {
            const callId = openCalls.shift()!;
            const r = submitTalkRealtimeRelayToolResult({
              relaySessionId: id,
              connId,
              callId,
              result: { result: `answer-${step}` },
              options: rand() < 0.5 ? { suppressResponse: true } : undefined,
            });
            if (r) {
              pendingOps.push(r.catch(() => undefined));
            }
          } else if (roll < 0.8) {
            const r = announceTalkRealtimeRelayAnswer({
              relaySessionId: id,
              connId,
              text: `Announcement ${seed}-${step}`,
            });
            if (r instanceof Promise) {
              pendingOps.push(r.catch(() => undefined));
            }
          } else if (roll < 0.9) {
            const cancelP = cancelTalkRealtimeRelayTurn({
              relaySessionId: id,
              connId,
              reason: rand() < 0.5 ? "barge-in" : "user-interrupt",
            });
            pendingOps.push(cancelP.catch(() => undefined));
            if (activeRespId && rand() < 0.7) {
              callbacks.onResponseDone?.({ status: "cancelled", responseId: activeRespId });
              activeRespId = undefined;
            }
          } else if (activeRespId) {
            callbacks.onResponseDone?.({ status: "completed", responseId: activeRespId });
            activeRespId = undefined;
          }
        } catch {
          // Expected when session transitioned or closed mid-chaos.
        }
      }

      await closeTalkRealtimeRelaySessionsForConnection(connId);
      await Promise.allSettled(pendingOps);
      activeRelaySessions.delete(id);

      expect(relaySessions.size, `seed=${seed} leaked active relaySessions`).toBe(0);
      expect(drainingRelaySessions.size, `seed=${seed} leaked drainingRelaySessions`).toBe(0);
    }
  });
});
