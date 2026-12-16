import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCallbacks,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const { FakeWebSocket } = await vi.hoisted(() => import("./realtime-voice-socket.test-support.js"));

vi.mock("./ws-runtime.js", () => ({
  WebSocket: FakeWebSocket,
}));

import { buildLiteLlmRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { parseSent, waitForRealtimeState } from "./realtime-voice-provider.test-support.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bridges: Array<{ close(): Promise<void> | void }> = [];

type BridgeCallbackMock<K extends keyof RealtimeVoiceBridgeCallbacks> = Mock<
  NonNullable<RealtimeVoiceBridgeCallbacks[K]>
>;

async function connectLiteLlmBridge(
  callbacks: {
    onAudio?: BridgeCallbackMock<"onAudio">;
    onClearAudio?: BridgeCallbackMock<"onClearAudio">;
    onToolCall?: BridgeCallbackMock<"onToolCall">;
    onTranscript?: BridgeCallbackMock<"onTranscript">;
    onError?: BridgeCallbackMock<"onError">;
    onResponseDone?: BridgeCallbackMock<"onResponseDone">;
    onEvent?: BridgeCallbackMock<"onEvent">;
  } = {},
) {
  const onAudio = callbacks.onAudio ?? vi.fn<RealtimeVoiceBridgeCallbacks["onAudio"]>();
  const onClearAudio =
    callbacks.onClearAudio ?? vi.fn<RealtimeVoiceBridgeCallbacks["onClearAudio"]>();
  const onToolCall =
    callbacks.onToolCall ?? vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onToolCall"]>>();
  const onTranscript =
    callbacks.onTranscript ?? vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onTranscript"]>>();
  const onError =
    callbacks.onError ?? vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onError"]>>();
  const onResponseDone =
    callbacks.onResponseDone ??
    vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onResponseDone"]>>();
  const onEvent =
    callbacks.onEvent ?? vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onEvent"]>>();
  const bridge: RealtimeVoiceBridge = buildLiteLlmRealtimeVoiceProvider().createBridge({
    providerConfig: {
      apiKey: "litellm-chaos-test", // pragma: allowlist secret
      model: "grok-voice-think-fast-2.0",
    },
    onAudio,
    onClearAudio,
    onToolCall,
    onTranscript,
    onError,
    onResponseDone,
    onEvent,
  });
  bridges.push(bridge);
  const index = FakeWebSocket.instances.length;
  const connecting = bridge.connect();
  await waitForRealtimeState(() => expect(FakeWebSocket.instances).toHaveLength(index + 1));
  const socket = FakeWebSocket.instances[index]!;
  socket.open();
  socket.emitServer({ type: "session.updated" });
  await connecting;
  return {
    bridge,
    socket,
    onAudio,
    onClearAudio,
    onToolCall,
    onTranscript,
    onError,
    onResponseDone,
    onEvent,
  };
}

describe("xAI / LiteLLM realtime voice chaos monkey and fuzzer", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close();
    }
  });

  it("flushes a deferred announcement when a pending tool call settles with suppressResponse", async () => {
    const { bridge, socket } = await connectLiteLlmBridge();

    socket.emitServer({ type: "response.created", response: { id: "resp-tool" } });
    socket.emitServer({
      type: "response.done",
      response: {
        id: "resp-tool",
        status: "completed",
        output: [
          {
            id: "item-call-1",
            type: "function_call",
            status: "completed",
            call_id: "call-1",
            name: "openclaw_agent_consult",
            arguments: '{"question":"Check status"}',
          },
        ],
      },
    });

    // An announcement arrives while the tool call is still pending.
    bridge.sendUserMessage?.("Background answer ready.", { toolChoice: "none" });
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toHaveLength(0);

    // Tool call settles with suppressResponse (e.g., barge-in cancel or already delivered).
    bridge.submitToolResult("call-1", { status: "cancelled" }, { suppressResponse: true });

    // The deferred announcement MUST flush immediately instead of deadlocking forever.
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toEqual([
      { type: "response.create", response: { tool_choice: "none" } },
    ]);
  });

  it("recovers from response.cancelled without leaving cancel-in-flight deadlocked", async () => {
    const { bridge, socket, onAudio, onTranscript, onEvent } = await connectLiteLlmBridge();
    const order: string[] = [];
    onTranscript.mockImplementation((role, text, isFinal) => {
      if (isFinal) {
        order.push(`transcript:${role}:${text}`);
      }
    });
    onEvent.mockImplementation((event) => {
      if (event.type === "response.cancelled") {
        order.push("event:response.cancelled");
      }
    });

    bridge.sendUserMessage?.("First turn.");
    socket.emitServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-user-1",
      transcript: "Check the kitchen",
    });
    socket.emitServer({ type: "response.created", response: { id: "resp-1" } });
    socket.emitServer({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-1",
      item_id: "item-asst-1",
      delta: "The kitchen light is",
    });
    bridge.handleBargeIn?.({ audioPlaybackActive: true });

    // Provider responds with response.cancelled instead of response.done.
    socket.emitServer({ type: "response.cancelled", response: { id: "resp-1" } });
    expect(order).toEqual([
      "transcript:user:Check the kitchen",
      "transcript:assistant:The kitchen light is",
      "event:response.cancelled",
    ]);

    bridge.sendUserMessage?.("Second turn after cancel.");
    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(2);

    socket.emitServer({ type: "response.created", response: { id: "resp-2" } });
    socket.emitServer({
      type: "response.output_audio.delta",
      response_id: "resp-2",
      item_id: "item-2",
      delta: Buffer.alloc(480).toString("base64"),
    });
    expect(onAudio).toHaveBeenCalledTimes(1);
  });

  it("releases responseCreateInFlight when cancel returns no active response", async () => {
    const { bridge, socket } = await connectLiteLlmBridge();

    bridge.sendUserMessage?.("First turn before response.created arrives.");
    bridge.handleBargeIn?.({ audioPlaybackActive: true });
    socket.emitServer({
      type: "error",
      error: { message: "Cancellation failed: no active response found" },
    });

    bridge.sendUserMessage?.("Recovery turn.");
    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(2);
  });

  it("recovers from active-response error after an earlier response already ended", async () => {
    const { bridge, socket } = await connectLiteLlmBridge();

    // First response finishes cleanly, leaving outputResponse = { id: "r-1", ended: true }.
    socket.emitServer({ type: "response.created", response: { id: "r-1" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "r-1", status: "completed", output: [] },
    });

    // Client requests a new response, but server says another response is already active.
    bridge.sendUserMessage?.("Announce after r-1.", { toolChoice: "none" });
    socket.emitServer({
      type: "error",
      error: { message: "Conversation already has an active response in progress: resp_vad" },
    });

    // Server finishes that active response without having emitted response.created for it.
    socket.emitServer({
      type: "response.done",
      response: { id: "resp_vad", status: "completed", output: [] },
    });

    // The deferred response.create MUST flush instead of being dropped by the stale r-1 fence!
    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(2);
    expect(creates[1]).toEqual({ type: "response.create", response: { tool_choice: "none" } });
  });

  it("survives malformed and fuzzed server frames without crashing or poisoning valid turns", async () => {
    const { bridge, socket, onError } = await connectLiteLlmBridge();
    const fuzzedEvents: unknown[] = [
      { type: "response.output_audio.delta" },
      { type: "response.output_audio.delta", delta: "" },
      { type: "response.output_text.delta", delta: "" },
      { type: "response.output_text.done" },
      { type: "conversation.item.input_audio_transcription.completed" },
      {
        type: "conversation.item.input_audio_transcription.failed",
        error: { message: "asr failed" },
      },
      { type: "response.function_call_arguments.delta", delta: "{" },
      {
        type: "response.function_call_arguments.done",
        item_id: "bad-1",
        call_id: "bad-call-1",
        name: "t",
        arguments: "{not json",
      },
      {
        type: "response.done",
        response: {
          id: "bad-r",
          status: "completed",
          output: [
            {
              id: "bad-1",
              type: "function_call",
              status: "completed",
              call_id: "bad-call-1",
              name: "t",
              arguments: "{not json",
            },
          ],
        },
      },
      {
        type: "response.done",
        response: {
          id: "bad-r2",
          status: "completed",
          output: [
            {
              id: "bad-2",
              type: "function_call",
              status: "completed",
              call_id: "bad-call-2",
              name: "t",
              arguments: "[1,2,3]",
            },
          ],
        },
      },
      { type: "unknown.future.event", payload: { nested: [1, null, "x"] } },
      { type: "error", error: null },
      { type: "error", error: { message: "Cancellation failed: no active response found" } },
    ];
    for (const frame of fuzzedEvents) {
      expect(() => socket.emitServer(frame as never)).not.toThrow();
    }
    expect(bridge.isConnected()).toBe(true);
    // Still able to send a normal user message and trigger a response.create.
    const beforeCreates = parseSent(socket).filter((e) => e.type === "response.create").length;
    bridge.sendUserMessage?.("Post-fuzz probe");
    expect(parseSent(socket).filter((e) => e.type === "response.create").length).toBeGreaterThan(
      beforeCreates,
    );
    // Transient errors must not have closed the bridge.
    expect(onError.mock.calls.length).toBeGreaterThanOrEqual(0);
  });

  it("seeded chaos monkey: 20 seeds x 80 randomized steps never deadlock response creation", async () => {
    const validAudio = Buffer.alloc(960, 0x11).toString("base64");
    for (let seed = 1; seed <= 20; seed += 1) {
      const rand = mulberry32(seed * 9973);
      const pendingCalls = new Set<string>();
      const { bridge, socket } = await connectLiteLlmBridge({
        onToolCall: vi.fn<NonNullable<RealtimeVoiceBridgeCallbacks["onToolCall"]>>((tc) => {
          pendingCalls.add(tc.callId);
        }),
      });
      let seq = 0;
      let activeRespId: string | null = null;
      let createInFlight = false;

      for (let step = 0; step < 80; step += 1) {
        const roll = rand();
        if (roll < 0.12) {
          bridge.sendAudio(Buffer.alloc(320, step & 0xff));
        } else if (roll < 0.24) {
          const toolChoice = rand() < 0.5 ? ("none" as const) : undefined;
          bridge.sendUserMessage?.(`msg-${seed}-${step}`, toolChoice ? { toolChoice } : undefined);
          createInFlight = true;
        } else if (roll < 0.34) {
          bridge.handleBargeIn?.({
            audioPlaybackActive: rand() < 0.7,
            force: rand() < 0.3,
          });
        } else if (roll < 0.44) {
          activeRespId = `r-${seed}-${++seq}`;
          createInFlight = false;
          socket.emitServer({ type: "response.created", response: { id: activeRespId } });
        } else if (roll < 0.56) {
          socket.emitServer({
            type: "response.output_audio.delta",
            response_id: activeRespId ?? `r-orphan-${seq}`,
            item_id: `item-${seq}`,
            delta: validAudio,
          });
        } else if (roll < 0.64) {
          const id = activeRespId ?? `r-done-${++seq}`;
          const emitTool = rand() < 0.35;
          const callId = `call-${seed}-${++seq}`;
          socket.emitServer({
            type: "response.done",
            response: {
              id,
              status: rand() < 0.8 ? "completed" : "cancelled",
              output: emitTool
                ? [
                    {
                      id: `fc-${seq}`,
                      type: "function_call",
                      status: "completed",
                      call_id: callId,
                      name: "openclaw_agent_consult",
                      arguments: JSON.stringify({ question: `q-${step}` }),
                    },
                  ]
                : [],
            },
          });
          activeRespId = null;
          createInFlight = false;
        } else if (roll < 0.7) {
          if (activeRespId) {
            socket.emitServer({ type: "response.cancelled", response: { id: activeRespId } });
            activeRespId = null;
            createInFlight = false;
          }
        } else if (roll < 0.78 && pendingCalls.size > 0) {
          const [callId] = pendingCalls;
          pendingCalls.delete(callId!);
          const suppress = rand() < 0.5;
          bridge.submitToolResult(
            callId!,
            { result: `ok-${step}` },
            suppress ? { suppressResponse: true } : undefined,
          );
        } else if (roll < 0.86) {
          socket.emitServer({
            type: "input_audio_buffer.speech_started",
            item_id: `u-${seq}`,
          });
          socket.emitServer({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: `u-${seq}`,
            transcript: `hello ${step}`,
          });
          socket.emitServer({
            type: "input_audio_buffer.speech_stopped",
            item_id: `u-${seq}`,
          });
        } else if (roll < 0.93) {
          bridge.acknowledgeMark();
        } else {
          socket.emitServer({
            type: "error",
            error: {
              message:
                rand() < 0.5
                  ? "Cancellation failed: no active response found"
                  : "Conversation already has an active response in progress: resp_x",
            },
          });
        }
      }

      // Quiesce: finish any active response, settle all pending tool calls, drain marks.
      if (activeRespId || createInFlight) {
        const quiesceId = activeRespId ?? `quiesce-${seed}`;
        if (!activeRespId) {
          socket.emitServer({
            type: "response.created",
            response: { id: quiesceId },
          });
        }
        socket.emitServer({
          type: "response.done",
          response: { id: quiesceId, status: "completed", output: [] },
        });
      }
      // Also clear any response.cancel in flight via no-active-response or response.done.
      socket.emitServer({
        type: "error",
        error: { message: "Cancellation failed: no active response found" },
      });
      for (const callId of pendingCalls) {
        pendingCalls.delete(callId);
        bridge.submitToolResult(callId, { result: "quiesce" }, { suppressResponse: true });
      }
      for (let i = 0; i < 100; i += 1) {
        bridge.acknowledgeMark();
      }
      // If a deferred response.create flushed during quiesce, drain up to 3 response rounds until idle.
      for (let round = 0; round < 3; round += 1) {
        const finalId = `quiesce-final-${seed}-${round}`;
        socket.emitServer({
          type: "response.created",
          response: { id: finalId },
        });
        socket.emitServer({
          type: "response.done",
          response: { id: finalId, status: "completed", output: [] },
        });
      }

      // INVARIANT: After quiescence, bridge MUST still be live and able to start a fresh response!
      const beforeProbe = parseSent(socket).filter((e) => e.type === "response.create").length;
      bridge.sendUserMessage?.(`quiesce-probe-${seed}`);
      const afterProbe = parseSent(socket).filter((e) => e.type === "response.create").length;
      const internal = bridge as unknown as Record<string, unknown>;
      expect(
        afterProbe,
        `seed=${seed} deadlocked response.create after quiescence: ${JSON.stringify({
          responseActive: internal.responseActive,
          responseCreateInFlight: internal.responseCreateInFlight,
          responseCancelInFlight: internal.responseCancelInFlight,
          responseCreatePending: internal.responseCreatePending,
          markQueue: (internal.markQueue as unknown[])?.length,
          pendingToolCallIds: [...((internal.pendingToolCallIds as Set<string>) ?? [])],
          outputResponse: internal.outputResponse,
          isConnected: bridge.isConnected(),
        })}`,
      ).toBeGreaterThan(beforeProbe);

      await bridge.close();
      expect(bridge.isConnected()).toBe(false);
    }
  });
});
