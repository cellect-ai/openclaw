import type {
  ChannelOutboundAdapter,
  ChannelOutboundContext,
} from "openclaw/plugin-sdk/channel-contract";
import {
  createMessageReceiptFromOutboundResults,
  createReplyToFanout,
  resolveOutboundSendDep,
} from "openclaw/plugin-sdk/channel-outbound";
import { attachChannelToResult } from "openclaw/plugin-sdk/channel-send-result";
import {
  renderPresentationForDelivery,
  renderMessagePresentationFallbackText,
  type MessagePresentation,
} from "openclaw/plugin-sdk/interactive-runtime";
import { chunkMarkdownTextWithMode } from "openclaw/plugin-sdk/reply-chunking";
import {
  resolveSendableOutboundReplyParts,
  sendPayloadMediaSequence,
} from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveMatrixReplyPublication } from "./matrix/projection-publication.js";
import {
  MATRIX_REPLY_DELIVERY_KEY,
  parseMatrixReplyDeliveryStatus,
} from "./matrix/reply-delivery-status.js";
import {
  editMessageMatrix,
  redactMessageMatrix,
  sendMessageMatrix,
  sendPollMatrix,
} from "./matrix/send.js";
import { splitMatrixOpenUIFence } from "./matrix/send/openui.js";
import {
  MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY,
  MATRIX_STREAM_PHASE_CONTENT_KEY,
  type MatrixExtraContentFields,
} from "./matrix/send/types.js";
import { matrixPresentationCapabilities } from "./presentation-capabilities.js";

const MATRIX_OPENCLAW_PRESENTATION_KEY = "com.openclaw.presentation" as const;
const MATRIX_OPENCLAW_PRESENTATION_TYPE = "message.presentation" as const;
const MATRIX_VOICE_TRANSCRIPT_CONTENT_KEY = "com.openclaw.voice_transcript" as const;
const MATRIX_LET_ME_KNOW_ANSWER_CONTENT_KEY = "ai.cellect.let_me_know_answer" as const;
const MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT = "---";

type MatrixChannelData = {
  editEventId?: string;
  fallbackReplyToId?: string;
  /** Previous voice transcript to redact after this threaded replacement lands. */
  supersedeEventId?: string;
  extraContent?: MatrixExtraContentFields;
};

function resolveMatrixEditEventId(payload: ReplyPayload): string | undefined {
  const editEventId = resolveMatrixChannelData(payload).editEventId?.trim();
  return editEventId || undefined;
}

function toMatrixOutboundResult<T extends { roomId: string }>(result: T) {
  const { roomId, ...delivery } = result;
  return { ...delivery, target: { kind: "room" as const, id: roomId } };
}

function resolveMatrixChannelData(payload: ReplyPayload): MatrixChannelData {
  const raw = asOptionalRecord(payload.channelData)?.matrix;
  return (asOptionalRecord(raw) as MatrixChannelData | undefined) ?? {};
}

function resolveMatrixPresentationContent(
  payload: ReplyPayload,
): Record<string, unknown> | undefined {
  const extraContent = asOptionalRecord(resolveMatrixChannelData(payload).extraContent);
  const presentation = asOptionalRecord(extraContent?.[MATRIX_OPENCLAW_PRESENTATION_KEY]);
  if (
    !presentation ||
    presentation.version !== 1 ||
    presentation.type !== MATRIX_OPENCLAW_PRESENTATION_TYPE
  ) {
    return undefined;
  }
  return presentation;
}

function renderMatrixPresentationPayload(params: {
  payload: ReplyPayload;
  presentation: MessagePresentation;
  fallbackText?: string;
}): ReplyPayload {
  const matrixData = resolveMatrixChannelData(params.payload);
  // Matrix clients consume the same structured event with different native UI.
  // Keep the producer's complete readable body instead of flattening its controls twice.
  const fallbackText = params.fallbackText?.trim()
    ? params.fallbackText
    : renderMessagePresentationFallbackText({
        text: params.payload.text,
        presentation: params.presentation,
        emptyFallback: MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT,
      });
  return {
    ...params.payload,
    text: fallbackText,
    channelData: {
      ...params.payload.channelData,
      matrix: {
        ...matrixData,
        extraContent: {
          [MATRIX_OPENCLAW_PRESENTATION_KEY]: {
            ...params.presentation,
            version: 1,
            type: MATRIX_OPENCLAW_PRESENTATION_TYPE,
          },
        },
      },
    },
  };
}

export function prepareMatrixReplyPayload(payload: ReplyPayload): Promise<ReplyPayload> {
  return renderPresentationForDelivery(
    {
      presentationCapabilities: matrixPresentationCapabilities,
      renderPresentation: (prepared, _sourcePresentation, fallbackText) =>
        renderMatrixPresentationPayload({
          payload: prepared,
          presentation: prepared.presentation,
          fallbackText,
        }),
    },
    payload,
  );
}

function resolveMatrixPayloadText(payload: ReplyPayload): string {
  const text = payload.text ?? "";
  if (text.trim() || !resolveMatrixPresentationContent(payload)) {
    return text;
  }
  return MATRIX_EMPTY_PRESENTATION_FALLBACK_TEXT;
}

/** Matrix event fields a reply carries beyond its body, currently its presentation. */
export function resolveMatrixExtraContent(
  payload: ReplyPayload,
): MatrixExtraContentFields | undefined {
  const presentation = resolveMatrixPresentationContent(payload);
  const raw = asOptionalRecord(resolveMatrixChannelData(payload).extraContent);
  const isFinalAnswer = raw?.[MATRIX_STREAM_PHASE_CONTENT_KEY] === "answer";
  const answerTrigger = resolveReplyTrigger(raw?.[MATRIX_LET_ME_KNOW_ANSWER_CONTENT_KEY]);
  const replyTrigger = isFinalAnswer
    ? resolveReplyTrigger(raw?.[MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY])
    : undefined;
  const deliveryId = asOptionalRecord(raw?.[MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY])?.deliveryId;
  const voice = asOptionalRecord(raw?.[MATRIX_VOICE_TRANSCRIPT_CONTENT_KEY]);
  const trustedVoice =
    voice?.version === 1 &&
    voice.type === "voice.transcript" &&
    (voice.role === "user" || voice.role === "assistant") &&
    typeof voice.id === "string"
      ? voice
      : undefined;
  // Decision transport only. The application/business owner verifies the
  // authenticated reviewer and immutable target before accepting any action.
  const decision = asOptionalRecord(raw?.["ai.cellect.card"]);
  const trustedDecision =
    decision?.type === "m.cellect.decision" &&
    decision.version === 1 &&
    decision.kind === "workflowApproval" &&
    typeof decision.id === "string" &&
    /^[A-Z0-9]{6}$/.test(decision.id) &&
    decision.workflowRef === `admin-action:${decision.id}` &&
    Number.isSafeInteger(decision.revision) &&
    Number(decision.revision) > 0 &&
    typeof decision.title === "string" &&
    decision.title.length > 0 &&
    decision.title.length <= 80 &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(decision.title) &&
    typeof decision.summary === "string" &&
    decision.summary.trim().length > 0 &&
    decision.summary.length <= 280 &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(decision.summary) &&
    Number.isSafeInteger(decision.expiresAtMs) &&
    typeof decision.status === "string" &&
    ["pending", "held", "approved", "declined", "expired", "cancelled"].includes(decision.status) &&
    Array.isArray(decision.decisions) &&
    decision.decisions.length > 0 &&
    decision.decisions.length <= 3 &&
    decision.decisions.every((item) => ["approve", "hold", "decline", "resume"].includes(item))
      ? {
          type: decision.type,
          version: decision.version,
          kind: decision.kind,
          id: decision.id,
          revision: decision.revision,
          status: decision.status,
          title: decision.title,
          summary: decision.summary,
          decisions: decision.decisions,
          expiresAtMs: decision.expiresAtMs,
          workflowRef: decision.workflowRef,
          ...(typeof decision.decidedByUserId === "string" &&
          /^@[^\s:]+:[^\s]+$/.test(decision.decidedByUserId)
            ? { decidedByUserId: decision.decidedByUserId }
            : {}),
        }
      : undefined;
  const trustedDelivery = parseMatrixReplyDeliveryStatus(raw?.[MATRIX_REPLY_DELIVERY_KEY]);
  if (
    !presentation &&
    !trustedVoice &&
    !trustedDecision &&
    !trustedDelivery &&
    !answerTrigger &&
    !isFinalAnswer
  ) {
    return undefined;
  }
  return {
    ...(presentation ? { [MATRIX_OPENCLAW_PRESENTATION_KEY]: presentation } : {}),
    ...(trustedVoice ? { [MATRIX_VOICE_TRANSCRIPT_CONTENT_KEY]: trustedVoice } : {}),
    ...(trustedDecision ? { "ai.cellect.card": trustedDecision } : {}),
    ...(trustedDelivery
      ? { msgtype: "m.notice", [MATRIX_REPLY_DELIVERY_KEY]: trustedDelivery }
      : {}),
    ...(answerTrigger ? { [MATRIX_LET_ME_KNOW_ANSWER_CONTENT_KEY]: answerTrigger } : {}),
    ...(replyTrigger
      ? {
          [MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY]: {
            ...replyTrigger,
            ...(typeof deliveryId === "string" && /^[0-9a-f-]{36}$/iu.test(deliveryId)
              ? { deliveryId }
              : {}),
          },
        }
      : {}),
    ...(isFinalAnswer ? { [MATRIX_STREAM_PHASE_CONTENT_KEY]: "answer" } : {}),
  };
}

function resolveReplyTrigger(value: unknown): { version: 1; triggerEventId: string } | undefined {
  const marker = asOptionalRecord(value);
  return marker?.version === 1 &&
    typeof marker.triggerEventId === "string" &&
    /^\$\S{1,254}$/u.test(marker.triggerEventId)
    ? { version: 1, triggerEventId: marker.triggerEventId }
    : undefined;
}

function resolveMatrixDeliveryProgress(
  onDeliveryResult: Parameters<
    NonNullable<ChannelOutboundAdapter["sendText"]>
  >[0]["onDeliveryResult"],
) {
  return onDeliveryResult
    ? async (result: Awaited<ReturnType<typeof sendMessageMatrix>>) => {
        await onDeliveryResult(attachChannelToResult("matrix", toMatrixOutboundResult(result)));
      }
    : undefined;
}

async function redactSupersededVoiceTranscript(params: {
  to: string;
  payload: ReplyPayload;
  sentMessageId: string | undefined;
  cfg: Parameters<NonNullable<ChannelOutboundAdapter["sendText"]>>[0]["cfg"];
  accountId?: string;
}): Promise<void> {
  const supersedeEventId = resolveMatrixChannelData(params.payload).supersedeEventId?.trim();
  if (
    !supersedeEventId ||
    !params.sentMessageId ||
    params.sentMessageId === "unknown" ||
    params.sentMessageId === supersedeEventId
  ) {
    return;
  }
  try {
    await redactMessageMatrix(params.to, supersedeEventId, {
      cfg: params.cfg,
      accountId: params.accountId,
      reason: "Revised voice transcript",
    });
  } catch {
    // The replacement is already in the thread. A failed redaction must not
    // hide that revision or fail the send.
    console.warn(
      JSON.stringify({
        evt: "matrix.voice_transcript_redact",
        outcome: "failed",
      }),
    );
  }
}

async function sendMatrixOutbound(
  ctx: ChannelOutboundContext,
  media?: Pick<
    ChannelOutboundContext,
    "mediaUrl" | "mediaLocalRoots" | "mediaReadFile" | "mediaAccess"
  >,
) {
  if (asOptionalRecord(ctx.deps)?.matrixPersonalReviewPresentation) {
    throw new Error("personal_review_presentation_requires_payload");
  }
  const send =
    resolveOutboundSendDep<typeof sendMessageMatrix>(ctx.deps, "matrix") ?? sendMessageMatrix;
  const result = await send(ctx.to, ctx.text, {
    cfg: ctx.cfg,
    ...media,
    replyToId: ctx.replyToId ?? undefined,
    threadId: ctx.threadId != null ? String(ctx.threadId) : undefined,
    accountId: ctx.accountId ?? undefined,
    audioAsVoice: ctx.audioAsVoice,
    deliveryQueueId: ctx.deliveryQueueId,
    deliveryPartIndex: ctx.deliveryPartIndex,
    ...(ctx.deliveryQueueId !== undefined ? { deliveryPartCount: ctx.deliveryPartCount } : {}),
    signal: ctx.signal,
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
    onPlatformSendDispatch: ctx.onPlatformSendDispatch,
    onDeliveryResult: resolveMatrixDeliveryProgress(ctx.onDeliveryResult),
  });
  return attachChannelToResult("matrix", toMatrixOutboundResult(result));
}

export const matrixOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  // A reply with an OpenUI view stays whole; the Matrix send lifts the view and
  // chunks only the remaining text, or chunks all of it when the view cannot be lifted.
  chunker: (text, limit) =>
    splitMatrixOpenUIFence(text) ? [text] : chunkMarkdownTextWithMode(text, limit, "length"),
  chunkerMode: "markdown",
  textChunkLimit: 4000,
  presentationCapabilities: matrixPresentationCapabilities,
  renderPresentation: renderMatrixPresentationPayload,
  sendPayload: async ({
    cfg,
    to,
    payload,
    mediaLocalRoots,
    mediaReadFile,
    mediaAccess,
    deps,
    replyToId,
    replyToIdSource,
    replyToMode,
    threadId,
    accountId,
    audioAsVoice,
    deliveryQueueId,
    signal,
    assertDirectAdapterHandoff,
    onPlatformSendDispatch,
    onDeliveryResult,
  }) => {
    const send =
      resolveOutboundSendDep<typeof sendMessageMatrix>(deps, "matrix") ?? sendMessageMatrix;
    const resolvedThreadId =
      threadId !== undefined && threadId !== null ? String(threadId) : undefined;
    const targetRoomId = to.replace(/^(?:matrix:)?(?:room:|channel:)?/i, "");
    const fallback = resolveMatrixChannelData(payload).fallbackReplyToId;
    const resolveReplyToId = createReplyToFanout({
      ...(replyToId != null ? { replyToId } : {}),
      ...(replyToIdSource !== undefined ? { replyToIdSource } : {}),
      ...(replyToMode !== undefined ? { replyToMode } : {}),
    });
    const urls = resolveSendableOutboundReplyParts(payload).mediaUrls;
    const payloadText = resolveMatrixPayloadText(payload);
    const { [MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY]: terminalTrigger, ...firstContent } =
      resolveMatrixExtraContent(payload) ?? {};
    // Only the gateway's verified Desk delivery injects this dependency. Model-authored
    // channelData alone cannot put a structured document into a Matrix event.
    const personalReview = asOptionalRecord(
      asOptionalRecord(deps)?.matrixPersonalReviewPresentation,
    );
    const reviewMarker =
      asOptionalRecord(asOptionalRecord(payload.channelData)?.matrix)?.personalReview === true;
    if (personalReview && !reviewMarker)
      throw new Error("personal_review_presentation_marker_missing");
    if (personalReview && reviewMarker) {
      if (
        typeof personalReview.body !== "string" ||
        personalReview.body.trim() !== payload.text?.trim() ||
        !asOptionalRecord(personalReview.openUI)
      ) {
        throw new Error("personal_review_presentation_changed");
      }
      firstContent["com.cellect.openui"] = personalReview.openUI;
    }
    const sendOptions = {
      cfg,
      mediaAccess,
      mediaLocalRoots,
      mediaReadFile,
      threadId: resolvedThreadId,
      accountId: accountId ?? undefined,
      deliveryQueueId,
      signal,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
      audioAsVoice: payload.audioAsVoice ?? audioAsVoice,
      onDeliveryResult: resolveMatrixDeliveryProgress(onDeliveryResult),
    };
    const editEventId = resolveMatrixEditEventId(payload);
    if (editEventId && urls.length === 0) {
      const eventId = await editMessageMatrix(to, editEventId, payloadText, {
        cfg,
        threadId: resolvedThreadId,
        accountId: accountId ?? undefined,
        extraContent: resolveMatrixExtraContent(payload),
        signal,
        assertDirectAdapterHandoff,
      });
      const roomId = to.replace(/^room:/i, "");
      return attachChannelToResult(
        "matrix",
        toMatrixOutboundResult({
          messageId: eventId,
          roomId,
          primaryMessageId: editEventId,
          content: payloadText,
          receipt: createMessageReceiptFromOutboundResults({
            kind: "text",
            ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
            results: [{ channel: "matrix", messageId: editEventId, roomId }],
          }),
        }),
      );
    }
    const sendPart = (text: string, index: number, mediaUrl?: string) =>
      send(to, text, {
        ...sendOptions,
        mediaUrl,
        replyToId: resolveReplyToId(),
        fallbackReplyToId:
          resolvedThreadId && typeof fallback === "string" && /^\$\S{1,254}$/u.test(fallback)
            ? fallback
            : undefined,
        deliveryPartIndex: index,
        deliveryPartCount: urls.length || 1,
        publication: resolveMatrixReplyPublication(
          payload,
          accountId ?? undefined,
          targetRoomId.startsWith("!") ? targetRoomId : undefined,
          resolvedThreadId,
          index,
          index === (urls.length || 1) - 1,
        ),
        extraContent:
          index === 0 && Object.keys(firstContent).length > 0 ? firstContent : undefined,
        ...(terminalTrigger && index === (urls.length || 1) - 1
          ? { terminalExtraContent: { [MATRIX_REPLY_TO_TRIGGER_CONTENT_KEY]: terminalTrigger } }
          : {}),
      });
    if (urls.length > 0) {
      const sentResults: Awaited<ReturnType<typeof sendMessageMatrix>>[] = [];
      await sendPayloadMediaSequence({
        text: payloadText,
        mediaUrls: urls,
        send: ({ text, mediaUrl, index }) => sendPart(text, index, mediaUrl),
        onResult: (result) => {
          sentResults.push(result);
        },
      });
      // URLs are already normalized; a successful sequence always has a last result.
      const lastResult = sentResults.at(-1)!;
      // One payload owns one receipt; keep every attachment and its original reply metadata.
      const receipt = createMessageReceiptFromOutboundResults({ results: sentResults });
      receipt.parts = receipt.parts.map((part, index) => ({ ...part, index }));
      return attachChannelToResult(
        "matrix",
        toMatrixOutboundResult({
          ...lastResult,
          primaryMessageId: receipt.primaryPlatformMessageId,
          receipt,
          content: sentResults.map((result) => result.content).join("\n"),
        }),
      );
    }
    const result = await sendPart(payloadText, 0);
    await redactSupersededVoiceTranscript({
      to,
      payload,
      sentMessageId: result.messageId,
      cfg,
      accountId: accountId ?? undefined,
    });
    return attachChannelToResult("matrix", toMatrixOutboundResult(result));
  },
  sendText: (ctx) => sendMatrixOutbound(ctx),
  sendMedia: (ctx) =>
    sendMatrixOutbound(ctx, {
      mediaUrl: ctx.mediaUrl,
      mediaLocalRoots: ctx.mediaLocalRoots,
      mediaReadFile: ctx.mediaReadFile,
      mediaAccess: ctx.mediaAccess,
    }),
  sendPoll: async ({ cfg, to, poll, threadId, accountId }) => {
    const resolvedThreadId = threadId !== undefined && threadId !== null ? threadId : undefined;
    const result = await sendPollMatrix(to, poll, {
      cfg,
      threadId: resolvedThreadId,
      accountId: accountId ?? undefined,
    });
    return {
      channel: "matrix",
      messageId: result.eventId,
      roomId: result.roomId,
      pollId: result.eventId,
    };
  },
};
