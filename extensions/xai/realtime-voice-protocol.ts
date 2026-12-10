import { randomUUID } from "node:crypto";
import type {
  RealtimeVoiceAudioFormat,
  RealtimeVoiceBargeInOptions,
  RealtimeVoicePlaybackItem,
  RealtimeVoiceToolResultOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  realtimeVoiceAudioDurationMs,
  toOpenAICompatibleRealtimeAudioFormat,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  XAI_REALTIME_DEFAULT_PREFIX_PADDING_MS,
  XAI_REALTIME_DEFAULT_SILENCE_DURATION_MS,
  XAI_REALTIME_DEFAULT_VAD_THRESHOLD,
  XAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
  XAI_REALTIME_MAX_PENDING_PLAYBACK_MARKS,
  mergeXaiRealtimeResponseToolChoice,
  serializeXaiRealtimeToolResult,
  type XaiRealtimeResponseToolChoice,
  type XaiRealtimeUserMessageOptions,
  type XaiRealtimeSessionUpdate,
  type XaiRealtimeVoiceBridgeConfig,
} from "./realtime-voice-config.js";

export class XaiRealtimePlaybackMarkOverflowError extends Error {}

type XaiAssistantAudioItem = {
  itemId: string;
  bytes: number;
  startTimestamp: number;
};

export abstract class XaiRealtimeVoiceProtocol {
  protected readonly audioFormat: RealtimeVoiceAudioFormat;
  protected markQueue: string[] = [];
  protected responseActive = false;
  protected outputAudioGeneration = 0;
  private interruptingPlayback = false;
  protected responseCreateInFlight = false;
  protected responseCancelInFlight = false;
  protected responseCreatePending = false;
  /** Tool choice the deferred response.create must carry once it is sent. */
  protected pendingResponseToolChoice: XaiRealtimeResponseToolChoice | undefined;
  /** Tool choice of the response.create sent and not yet acknowledged. */
  protected inFlightResponseToolChoice: XaiRealtimeResponseToolChoice | undefined;
  /** Tool choice of the live response; a function call in a "none" response is refused. */
  protected activeResponseToolChoice: XaiRealtimeResponseToolChoice | undefined;
  protected pendingToolCallIds = new Set<string>();
  protected latestMediaTimestamp = 0;
  protected assistantAudioItem: XaiAssistantAudioItem | null = null;
  protected toolCallBuffers = new Map<string, { name: string; callId: string; args: string }>();
  protected deliveredToolCallKeys = new Set<string>();
  protected pendingToolResultAcks = new Set<string>();
  protected conversationId: string | null = null;

  constructor(protected readonly config: XaiRealtimeVoiceBridgeConfig) {
    this.audioFormat = config.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
  }

  protected abstract sendEvent(event: unknown, detail?: string): void;

  protected sendUserMessageNow(text: string, options?: XaiRealtimeUserMessageOptions): void {
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    this.requestResponseCreate(options?.toolChoice);
  }

  protected submitToolResultNow(
    callId: string,
    output: string,
    options?: RealtimeVoiceToolResultOptions,
  ): void {
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output,
      },
    });
    this.pendingToolResultAcks.add(callId);
    this.pendingToolCallIds.delete(callId);
    if (options?.suppressResponse === true) {
      this.flushPendingResponseCreate();
      return;
    }
    this.requestResponseCreate();
  }

  acknowledgeMark(markName?: string): void {
    if (this.markQueue.length === 0) {
      return;
    }
    if (markName) {
      const index = this.markQueue.indexOf(markName);
      if (index < 0) {
        return;
      }
      this.markQueue.splice(index, 1);
    } else {
      this.markQueue.shift();
    }
    if (this.markQueue.length === 0) {
      this.flushPendingResponseCreate();
    }
  }

  handleBargeIn(options?: RealtimeVoiceBargeInOptions): void {
    this.interruptPlayback("barge-in", options);
  }

  protected handleServerVadBargeIn(): void {
    this.interruptPlayback("server-vad-barge-in");
  }

  private audioEndMs(item: XaiAssistantAudioItem): number {
    const producedAudioMs = Math.floor(realtimeVoiceAudioDurationMs(this.audioFormat, item.bytes));
    const playbackAudioMs = Math.max(0, this.latestMediaTimestamp - item.startTimestamp);
    return Math.min(producedAudioMs, playbackAudioMs);
  }

  private interruptPlayback(
    reason: "barge-in" | "server-vad-barge-in",
    options?: RealtimeVoiceBargeInOptions,
  ): void {
    // Wire observers can synchronously reenter before the sink clears its snapshot.
    if (this.interruptingPlayback) {
      return;
    }
    this.interruptingPlayback = true;
    try {
      const item = this.assistantAudioItem;
      const hasLegacyPlayback =
        this.markQueue.length > 0 ||
        (reason === "barge-in" && (this.responseActive || options?.audioPlaybackActive === true));
      // Timestamp/mark-only transports retain their shipped clock contract;
      // an empty native snapshot means all prior audio was already heard.
      const playbackState: readonly RealtimeVoicePlaybackItem[] = this.config.getPlaybackState
        ? this.config.getPlaybackState()
        : item && hasLegacyPlayback
          ? [{ itemId: item.itemId, audioEndMs: this.audioEndMs(item) }]
          : [];
      const playbackItems = playbackState.map(({ itemId, audioEndMs }) => ({ itemId, audioEndMs }));
      const cancelResponse =
        reason === "barge-in" &&
        (this.responseActive || this.responseCreateInFlight || playbackItems.length > 0) &&
        !this.responseCancelInFlight;
      this.outputAudioGeneration += 1;
      this.markQueue = [];
      this.assistantAudioItem = null;
      if (this.responseActive || this.responseCreateInFlight) {
        this.responseCancelInFlight = true;
      }
      // xAI requires manual cancellation before truncating even completed playback.
      // Only active generation has a later response.done; VAD owns its cancellation.
      if (cancelResponse) {
        this.sendEvent({ type: "response.cancel" }, `reason=${reason}`);
      }
      // Clear playback on every provider, but trim provider history after server-VAD
      // barge-in only for protocols that accept OpenAI's truncate event. Gemini Live does not.
      const truncateHistory =
        reason !== "server-vad-barge-in" ||
        this.config.supportsServerVadAssistantAudioTruncation !== false;
      for (const playbackItem of truncateHistory ? playbackItems : []) {
        this.sendEvent(
          {
            type: "conversation.item.truncate",
            item_id: playbackItem.itemId,
            content_index: 0,
            audio_end_ms: playbackItem.audioEndMs,
          },
          `reason=${reason} audioEndMs=${playbackItem.audioEndMs}`,
        );
      }
      // The sink can request replacement generation when cleared; trim its history first.
      this.config.onClearAudio("barge-in");
    } finally {
      this.interruptingPlayback = false;
    }
    // Observer requests wait until history and the sink are cleared. Server VAD
    // owns its next response; only a host interruption drains this gate.
    if (reason === "barge-in") {
      this.flushPendingResponseCreate();
    }
  }

  protected buildSessionUpdate(): XaiRealtimeSessionUpdate {
    const cfg = this.config;
    const format = toOpenAICompatibleRealtimeAudioFormat(this.audioFormat);
    const isGeminiLive = cfg.model?.startsWith("gemini-") === true;
    return {
      type: "session.update",
      session: {
        instructions: cfg.instructions,
        voice: cfg.voice ?? (isGeminiLive ? "Kore" : "eve"),
        output_modalities: ["audio"],
        turn_detection: {
          type: "server_vad",
          threshold: cfg.vadThreshold ?? XAI_REALTIME_DEFAULT_VAD_THRESHOLD,
          prefix_padding_ms: cfg.prefixPaddingMs ?? XAI_REALTIME_DEFAULT_PREFIX_PADDING_MS,
          silence_duration_ms: cfg.silenceDurationMs ?? XAI_REALTIME_DEFAULT_SILENCE_DURATION_MS,
        },
        audio: {
          input: {
            format,
            transcription: {
              model: XAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
              ...(cfg.language ? { language_hint: cfg.language } : {}),
            },
          },
          output: {
            format,
            ...(isGeminiLive ? { transcription: {} } : {}),
          },
        },
        ...(!isGeminiLive && cfg.sessionResumption === true
          ? { resumption: { enabled: true } }
          : {}),
        ...(!isGeminiLive && cfg.reasoningEffort
          ? { reasoning: { effort: cfg.reasoningEffort } }
          : {}),
        ...(cfg.tools?.length
          ? {
              tools: cfg.tools,
              tool_choice: "auto",
            }
          : {}),
      },
    };
  }

  protected emitToolCallOnce(fields: {
    itemId?: string;
    callId?: string;
    name?: string;
    rawArgs?: string;
  }): void {
    if (!this.config.onToolCall) {
      return;
    }
    const itemId = fields.itemId || fields.callId || "unknown";
    const callId = fields.callId || itemId;
    const name = fields.name || "";
    const dedupeKey = fields.itemId || fields.callId || `${name}:${fields.rawArgs ?? ""}`;
    if (this.deliveredToolCallKeys.has(dedupeKey)) {
      return;
    }
    let args: unknown;
    try {
      args = JSON.parse(fields.rawArgs || "{}");
    } catch {
      this.rejectToolCallArguments({
        itemId,
        callId,
        dedupeKey,
        reason: "malformed-json",
      });
      return;
    }
    if (!isRecord(args)) {
      this.rejectToolCallArguments({
        itemId,
        callId,
        dedupeKey,
        reason: "non-object-json",
      });
      return;
    }
    this.deliveredToolCallKeys.add(dedupeKey);
    if (this.activeResponseToolChoice === "none") {
      this.refuseToolCallInToolFreeResponse({ itemId, callId, name });
      return;
    }
    this.pendingToolCallIds.add(callId);
    this.config.onToolCall({ itemId, callId, name, args });
  }

  private refuseToolCallInToolFreeResponse(params: {
    itemId: string;
    callId: string;
    name: string;
  }): void {
    // Grok through LiteLLM accepts tool_choice "none" and still calls tools. The
    // provider pauses until every call has an output, so answer it here; no new
    // response.create, or the refusal would start another turn.
    this.config.onEvent?.({
      direction: "server",
      type: "tool_call.refused",
      detail: `reason=tool_choice_none name=${params.name}`,
      itemId: params.itemId,
    });
    this.submitToolResultNow(
      params.callId,
      serializeXaiRealtimeToolResult({
        error: "Tools are unavailable while announcing an answer.",
      }),
      { suppressResponse: true },
    );
  }

  private rejectToolCallArguments(params: {
    itemId: string;
    callId: string;
    dedupeKey: string;
    reason: string;
  }): void {
    // xAI pauses until every function call receives an output. Treat rejection as
    // terminal and dedupe it before sending so replay cannot complete the call twice.
    this.deliveredToolCallKeys.add(params.dedupeKey);
    this.config.onEvent?.({
      direction: "server",
      type: "tool_call.arguments.rejected",
      detail: `reason=${params.reason}`,
      itemId: params.itemId,
    });
    this.submitToolResultNow(params.callId, '{"error":"Invalid tool arguments."}');
  }

  protected requestResponseCreate(toolChoice?: XaiRealtimeResponseToolChoice): void {
    const merged = mergeXaiRealtimeResponseToolChoice(this.pendingResponseToolChoice, toolChoice);
    // xAI requires every parallel function output before one response.create, and
    // relay playback must drain before the next response starts.
    if (
      this.responseActive ||
      this.responseCreateInFlight ||
      this.responseCancelInFlight ||
      this.markQueue.length > 0 ||
      this.pendingToolCallIds.size > 0 ||
      this.interruptingPlayback
    ) {
      this.responseCreatePending = true;
      this.pendingResponseToolChoice = merged;
      return;
    }
    this.responseCreatePending = false;
    this.pendingResponseToolChoice = undefined;
    this.responseCreateInFlight = true;
    this.inFlightResponseToolChoice = merged;
    // Gemini Live through LiteLLM has no tool_choice on response.create; the
    // refusal of a call in a "none" response still applies there.
    const sendToolChoice = merged !== undefined && !this.config.model?.startsWith("gemini-");
    this.sendEvent(
      sendToolChoice
        ? { type: "response.create", response: { tool_choice: merged } }
        : { type: "response.create" },
    );
  }

  protected shouldFenceResponseEvent(
    eventType: string,
    responseId: string | undefined,
    outputResponse: { id?: string; ended: boolean } | undefined,
  ): boolean {
    if (!eventType.startsWith("response.") || eventType === "response.created" || !outputResponse) {
      return false;
    }
    if (outputResponse.ended) {
      const responseBusy =
        this.responseActive || this.responseCreateInFlight || this.responseCancelInFlight;
      return !responseBusy || (responseId !== undefined && responseId === outputResponse.id);
    }
    return (
      responseId !== undefined &&
      outputResponse.id !== undefined &&
      responseId !== outputResponse.id
    );
  }

  protected clearActiveResponseTurn(): void {
    this.markQueue = [];
    this.assistantAudioItem = null;
    this.responseActive = false;
    this.responseCreateInFlight = false;
    this.responseCancelInFlight = false;
    this.toolCallBuffers.clear();
  }

  protected flushPendingResponseCreate(): void {
    if (!this.responseCreatePending) {
      return;
    }
    const toolChoice = this.pendingResponseToolChoice;
    this.responseCreatePending = false;
    this.pendingResponseToolChoice = undefined;
    this.requestResponseCreate(toolChoice);
  }

  /** A rejected response.create is owed again with the tool choice it carried. */
  protected deferRejectedResponseCreate(): void {
    this.responseCreatePending = true;
    this.pendingResponseToolChoice = mergeXaiRealtimeResponseToolChoice(
      this.pendingResponseToolChoice,
      this.inFlightResponseToolChoice,
    );
    this.inFlightResponseToolChoice = undefined;
  }

  protected resetRealtimeSessionState(options: { preserveToolCallState?: boolean } = {}): void {
    this.markQueue = [];
    this.responseActive = false;
    this.responseCreateInFlight = false;
    this.responseCancelInFlight = false;
    this.responseCreatePending = false;
    this.pendingResponseToolChoice = undefined;
    this.inFlightResponseToolChoice = undefined;
    this.activeResponseToolChoice = undefined;
    this.assistantAudioItem = null;
    this.resetInputTranscripts();
    if (!options.preserveToolCallState) {
      this.pendingToolCallIds.clear();
      this.toolCallBuffers.clear();
      this.deliveredToolCallKeys.clear();
      this.pendingToolResultAcks.clear();
    }
  }

  protected createPlaybackMark(): string {
    // Playback marks gate the next response. Dropping one would invent an
    // acknowledgement, so fail before delivering audio that cannot be tracked.
    if (this.markQueue.length >= XAI_REALTIME_MAX_PENDING_PLAYBACK_MARKS) {
      throw new XaiRealtimePlaybackMarkOverflowError(
        `xAI realtime voice playback mark limit exceeded (${XAI_REALTIME_MAX_PENDING_PLAYBACK_MARKS})`,
      );
    }
    const markName = `audio-${randomUUID()}`;
    this.markQueue.push(markName);
    return markName;
  }

  protected abstract resetInputTranscripts(): void;
}
