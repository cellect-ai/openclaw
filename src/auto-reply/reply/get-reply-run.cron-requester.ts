import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { createCronCreatorAuthorityCapability } from "../../agents/cron-creator-authority-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import { sessionCreatorProfileId } from "../../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolvePersonalCronProfileId } from "../../cron/personal-management.js";
import { normalizeCronAuthenticatedChannelRequester } from "../../cron/tools-allow-provenance.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";

const log = createSubsystemLogger("cron");

/** Native rooms do not identify a person; only the verified sender of this input does. */
export function resolveReplyPersonalCronProfileId(
  context: MsgContext,
  authority?: AdmittedRunOperatorAuthority,
) {
  const id = resolvePersonalCronProfileId(authority);
  return id &&
    getRequesterProfile(context)?.id === id &&
    !context.SenderIsBot &&
    !context.InternalTurnSource
    ? id
    : undefined;
}

/** A queued human input gets a new run ID. Retain editing, not the original runtime or host grant. */
export function bindQueuedPersonalCronEditor(profileId: string | undefined) {
  return profileId
    ? (runId: string, authority?: AdmittedRunOperatorAuthority) =>
        resolvePersonalCronProfileId(authority) === profileId
          ? createCronCreatorAuthorityCapability(
              runId,
              { kind: "unknown" },
              undefined,
              undefined,
              undefined,
              undefined,
              { personalProfileId: profileId, personalEditsOnly: true },
            )
          : undefined
    : undefined;
}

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

/** Capture the original source once; a queued start checks its admitted owner once more. */
export function createReplyCronAuthorityFactory(
  commandOwnerContext: object | undefined,
  params: Parameters<typeof resolveReplyCronChannelRequester>[1] & {
    channel: string;
    sourceTurnId?: string;
    chatId?: string;
    eventId?: string;
    matrixContext?: MsgContext;
    personalProfileId?: string;
    creationSession?: Pick<SessionEntry, "owner" | "createdActor">;
  },
) {
  const authority = commandOwnerContext && getCommandOwnerAuthority(commandOwnerContext);
  const requester =
    commandOwnerContext && resolveReplyCronChannelRequester(commandOwnerContext, params);
  // A linked owner manages by its profile's grant; an asserted owner has no grant (owner list).
  const grant = authority?.operatorAuthority?.grant;
  if (!authority || !requester || (grant && grant.automations !== "manage")) {
    const personalProfileId = params.personalProfileId;
    const matrixOwner = params.matrixContext
      ? resolveReplyMatrixRequesterOwner(params.matrixContext, params.sourceTurnId)
      : undefined;
    if (personalProfileId) {
      // Keep the existing native creation grant; editing only needs the speaker’s own job.
      const owner = params.creationSession?.owner?.actor;
      const canCreate =
        (owner?.type === "human" && owner.id === personalProfileId) ||
        sessionCreatorProfileId(params.creationSession?.createdActor) === personalProfileId;
      return (runId: string) =>
        createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: params.channel },
          undefined,
          matrixOwner?.isCurrent,
          undefined,
          canCreate ? true : undefined,
          { personalProfileId, personalEditsOnly: canCreate ? undefined : true },
          matrixOwner,
        );
    }
    return matrixOwner
      ? (runId: string) =>
          matrixOwner.isCurrent()
            ? createCronCreatorAuthorityCapability(
                runId,
                { kind: "external", channel: matrixOwner.channel },
                undefined,
                matrixOwner.isCurrent,
                undefined,
                undefined,
                undefined,
                matrixOwner,
              )
            : undefined
      : undefined;
  }
  const owner = {
    channel: requester.channel,
    accountId: requester.accountId,
    senderId: requester.senderId,
  };
  return (runId: string, isCurrentOwner = () => authority.isCurrent()) =>
    isCurrentOwner()
      ? createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: params.channel },
          { source: "channel-owner" },
          undefined,
          requester,
          undefined,
          { personalProfileId: params.personalProfileId },
          {
            isCurrent: isCurrentOwner,
            ...owner,
            sourceTurnId: params.sourceTurnId,
            chatId: params.chatId,
            eventId: params.eventId,
          },
        )
      : undefined;
}
function resolveReplyMatrixRequesterOwner(context: MsgContext, sourceTurnId?: string) {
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
  return {
    channel: "matrix",
    accountId: normalizeAccountId(context.AccountId),
    senderId,
    sourceTurnId,
    chatId: roomId,
    eventId,
    isCurrent: () => resolveGateway?.() === gateway,
  };
}
/** Preserve an admitted native Matrix message as a requester, without issuing operator grants. */
export function createReplyMatrixRequesterFactory(context: MsgContext, sourceTurnId?: string) {
  const owner = resolveReplyMatrixRequesterOwner(context, sourceTurnId);
  if (!owner) {
    return undefined;
  }
  return (runId: string) =>
    owner.isCurrent()
      ? createCronCreatorAuthorityCapability(
          runId,
          { kind: "external", channel: owner.channel },
          undefined,
          owner.isCurrent,
          undefined,
          undefined,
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
    : !owner.isCurrent()
      ? "owner-revoked"
      : (owner.operatorAuthority?.grant.automations ?? "manage") !== "manage"
        ? "grant-without-manage"
        : "ingress-identity-mismatch";
  log.info("cron: owner turn without management authority", {
    channel: params.channel,
    accountId: normalizeAccountId(params.accountId),
    reason,
  });
}
