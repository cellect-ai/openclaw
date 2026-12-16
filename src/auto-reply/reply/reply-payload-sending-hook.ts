import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type {
  PluginHookReplyPayloadSendingContext,
  PluginHookReplyUsageState,
} from "../../plugins/hook-types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  bindReplyPublication,
  detachReplyPublicationPrefix,
  finishReplyPublicationPrefix,
} from "../reply-publication.js";
import { nativeFinalDeliveryReference } from "./native-final-delivery.js";
import type { ReplyDispatchKind } from "./reply-dispatcher.types.js";

export async function runReplyPayloadSendingHook(
  params: {
    payload: ReplyPayload;
    kind: ReplyDispatchKind;
    channel?: string;
    sessionKey?: string;
    runId?: string;
    usageState?: PluginHookReplyUsageState;
    context: PluginHookReplyPayloadSendingContext;
  },
  hookRunner = getGlobalHookRunner(),
): Promise<ReplyPayload | null> {
  if (!hookRunner?.hasHooks("reply_payload_sending")) {
    return params.payload;
  }

  const originalText = params.payload.text;
  const event = {
    payload: params.payload,
    kind: params.kind,
    channel: params.channel,
    sessionKey: params.sessionKey,
    runId: params.runId,
    usageState: params.usageState,
  };
  const publication = bindReplyPublication(event, {
    ...params,
    nativeFinal: nativeFinalDeliveryReference(params.payload),
  });
  const detached = detachReplyPublicationPrefix(params.payload);
  event.payload = copyReplyPayloadMetadata(params.payload, detached);
  const publishedEvent = Object.assign(event, {
    publicationId: publication.publicationId,
    publishedAtMs: publication.publishedAtMs,
  });
  const result = await hookRunner.runReplyPayloadSending(publishedEvent, params.context);

  if (result?.cancel) {
    return null;
  }
  const payload = (result?.payload as ReplyPayload | undefined) ?? event.payload;
  const ownedPayload = copyReplyPayloadMetadata(params.payload, payload);
  const finalPayload =
    detached === params.payload
      ? ownedPayload
      : copyReplyPayloadMetadata(ownedPayload, finishReplyPublicationPrefix(ownedPayload));
  const metadata = getReplyPayloadMetadata(params.payload);
  if (
    params.kind === "final" &&
    params.runId &&
    (metadata?.runFailureReply || metadata?.terminalProviderError) &&
    finalPayload.text?.trim() &&
    finalPayload.text !== originalText
  ) {
    setReplyPayloadMetadata(finalPayload, {
      rewrittenFailure: { runId: params.runId, originalText },
    });
  }
  return finalPayload;
}
