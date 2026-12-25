import { copyReplyPublication } from "../../../auto-reply/reply-publication.js";
import type { ReplyPayload } from "../../../auto-reply/types.js";
import {
  type MessagePresentation,
  type MessagePresentationBlock,
  normalizeMessagePresentation,
  renderMessagePresentationFallbackText,
} from "../../../interactive/payload.js";
import type { ChannelPresentationCapabilities } from "../outbound.types.js";
import { adaptMessagePresentationForChannel } from "./presentation-limits.js";

function withoutPresentation(payload: ReplyPayload): ReplyPayload {
  const { presentation: _presentation, presentationTextMode: _mode, ...rest } = payload;
  copyReplyPublication(payload, rest);
  return rest;
}

export async function renderPresentationForDelivery(
  handler: {
    presentationCapabilities?: ChannelPresentationCapabilities;
    renderPresentation?: (
      payload: ReplyPayload & { presentation: MessagePresentation },
      sourcePresentation?: MessagePresentation,
      fallbackText?: string,
    ) => ReplyPayload | null | Promise<ReplyPayload | null>;
  },
  payload: ReplyPayload,
): Promise<ReplyPayload> {
  const presentation = normalizeMessagePresentation(payload.presentation);
  if (!presentation) {
    return payload;
  }
  const adaptedPresentation = adaptMessagePresentationForChannel({
    presentation,
    capabilities: handler.presentationCapabilities,
  });
  const textIsFallback = payload.presentationTextMode === "fallback";
  const authoredFallbackText = textIsFallback && payload.text?.trim() ? payload.text : undefined;
  const countDataBlocks = (blocks: readonly MessagePresentationBlock[]) =>
    blocks.filter((block) => block.type === "table" || block.type === "chart").length;
  const hasInteractiveBlocks = presentation.blocks.some(
    (block) => block.type === "buttons" || block.type === "select",
  );
  if (
    authoredFallbackText &&
    !hasInteractiveBlocks &&
    countDataBlocks(presentation.blocks) > 0 &&
    countDataBlocks(adaptedPresentation.blocks) === 0
  ) {
    return withoutPresentation(payload);
  }
  const adaptedPayload = {
    ...payload,
    ...(textIsFallback ? { text: undefined } : {}),
    presentation: adaptedPresentation,
  };
  copyReplyPublication(payload, adaptedPayload);
  const rendered = handler.renderPresentation
    ? await handler.renderPresentation(
        adaptedPayload,
        presentation,
        textIsFallback ? payload.text : undefined,
      )
    : null;
  if (rendered) {
    copyReplyPublication(payload, rendered);
    return withoutPresentation(rendered);
  }
  const fallback = {
    ...withoutPresentation(payload),
    text:
      authoredFallbackText ??
      renderMessagePresentationFallbackText({
        text: textIsFallback ? undefined : payload.text,
        presentation,
      }),
  };
  copyReplyPublication(payload, fallback);
  return fallback;
}
