import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { normalizeCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import type { MsgContext } from "../templating.js";

const log = createSubsystemLogger("cron");

/** Map fresh native ingress identity, not message text or stored delivery, to a requester. */
export function resolveReplyCronChannelRequester(
  context: object,
  params: {
    channel?: string;
    senderId?: string;
    accountId?: string;
  },
) {
  const owner = getCommandOwnerAuthority(context);
  const principal = owner?.channelPrincipal;
  if (
    !principal ||
    !owner.isCurrent() ||
    principal.channelId !== params.channel ||
    principal.accountId !== normalizeAccountId(params.accountId) ||
    principal.senderId !== params.senderId
  ) {
    return undefined;
  }
  return normalizeCronAuthenticatedChannelRequester({
    version: 1,
    channel: principal.channelId,
    accountId: principal.accountId,
    senderId: principal.senderId,
  });
}

/** Capture the original source once; queued admission may refresh its live owner check. */
export function createReplyCronAuthorityFactory(
  commandOwnerContext: object | undefined,
  params: Parameters<typeof resolveReplyCronChannelRequester>[1] & {
    channel: string;
    sourceTurnId?: string;
    chatId?: string;
    eventId?: string;
    matrixContext?: MsgContext;
  },
) {
  const authority = commandOwnerContext && getCommandOwnerAuthority(commandOwnerContext);
  const requester =
    commandOwnerContext && resolveReplyCronChannelRequester(commandOwnerContext, params);
  if (!authority || !requester) {
    return params.matrixContext
      ? createReplyMatrixRequesterFactory(params.matrixContext, params.sourceTurnId)
      : undefined;
  }
  const owner = {
    channel: requester.channel,
    accountId: requester.accountId,
    senderId: requester.senderId,
  };
  return (runId: string, isCurrentOwner = () => authority.isCurrent()) =>
    createCronCreatorAuthorityCapability(
      runId,
      { kind: "external", channel: params.channel },
      { source: "channel-owner", isCurrent: isCurrentOwner },
      undefined,
      requester,
      {
        isCurrent: isCurrentOwner,
        ...owner,
        sourceTurnId: params.sourceTurnId,
        chatId: params.chatId,
        eventId: params.eventId,
      },
    );
}
/** Preserve an admitted native Matrix message as a requester, without issuing operator grants. */
export function createReplyMatrixRequesterFactory(context: MsgContext, sourceTurnId?: string) {
  const resolveGateway = readChannelContextGatewayContextResolver(context);
  const gateway = resolveGateway?.();
  const senderId = context.SenderId;
  const roomId = context.NativeChannelId;
  const eventId = context.MessageSidFull ?? context.MessageSid;
  const native = context.ChannelContext;
  if (
    !gateway ||
    !sourceTurnId ||
    context.OriginatingChannel !== "matrix" ||
    context.SenderIsBot ||
    context.SenderIsSelf ||
    native?.sender?.isBot ||
    !senderId?.startsWith("@") ||
    native?.sender?.id !== senderId ||
    !roomId?.startsWith("!") ||
    native.chat?.id !== roomId ||
    !eventId?.startsWith("$") ||
    native.chat.eventId !== eventId
  ) {
    return undefined;
  }
  const owner = {
    channel: "matrix",
    accountId: normalizeAccountId(context.AccountId),
    senderId,
    sourceTurnId,
    chatId: roomId,
    eventId,
    isCurrent: () => resolveGateway?.() === gateway,
  };
  return (runId: string) =>
    owner.isCurrent()
      ? createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: owner.channel },
          undefined,
          owner.isCurrent,
          undefined,
          owner,
        )
      : undefined;
}

/**
 * A configured owner whose ingress identity the host did not bind keeps caller-scoped
 * automations. Record why: the tool itself only reports "cron job not found".
 */
export function logReplyCronOwnerWithoutAuthority(
  context: object,
  params: { channel?: string; accountId?: string },
): void {
  const owner = getCommandOwnerAuthority(context);
  const reason = !owner?.channelPrincipal
    ? "ingress-identity-unbound"
    : owner.isCurrent()
      ? "ingress-identity-mismatch"
      : "owner-revoked";
  log.info("cron: owner turn without management authority", {
    channel: params.channel,
    accountId: normalizeAccountId(params.accountId),
    reason,
  });
}
