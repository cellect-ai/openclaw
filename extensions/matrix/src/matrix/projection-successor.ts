import { ProjectionError } from "./projection-error.js";

const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const ROOT = /^\$\S{1,254}$/;
const DIRECT_SESSION = /^agent:cellect-fi-(?:user|admin):slack:direct:([uw][a-z0-9]+)$/i;

export type SlackDirectSuccessor = {
  bindingId: string;
  predecessorBindingId: string;
  accountId: string;
  roomId: string;
  threadRootEventId: string;
  peerSenderId: string;
};

/** Same room and thread root, on the running roster account, never a new root. */
export function slackDirectSuccessor(input: {
  predecessorBindingId: string;
  roomId: string;
  threadRootEventId: string;
  accountId: string;
  targetSessionKey: string;
  externalSource: unknown;
}): SlackDirectSuccessor {
  const session = DIRECT_SESSION.exec(input.targetSessionKey);
  const peerSenderId = session?.[1]?.toUpperCase();
  const roomId = input.roomId;
  const root = input.threadRootEventId;
  const accountId = input.accountId;
  const source = input.externalSource;
  const sourceRecord = source && typeof source === "object" && !Array.isArray(source)
    ? source as Record<string, unknown> : undefined;
  const marker = `:${roomId}:`;
  const boundary = input.predecessorBindingId.indexOf(marker);
  const predecessorAccount = boundary > 0 ? input.predecessorBindingId.slice(0, boundary) : "";
  const predecessorRoot = boundary > 0 ? input.predecessorBindingId.slice(boundary + marker.length) : "";
  const bindingId = `${accountId}:${roomId}:${root}`;
  if (!session || !peerSenderId || !roomId.startsWith("!") || roomId.length > 255
    || !ACCOUNT.test(accountId) || !ROOT.test(root) || !ACCOUNT.test(predecessorAccount)
    || predecessorAccount === accountId || predecessorRoot !== root
    || bindingId.length > 256 || /[\u0000-\u001f\u007f]/.test(bindingId)
    || !sourceRecord || sourceRecord.provider !== "slack"
    || sourceRecord.rootMessageId !== input.targetSessionKey
    || sourceRecord.peerSenderId !== peerSenderId
    || typeof sourceRecord.channelId !== "string" || !/^D[A-Z0-9]+$/.test(sourceRecord.channelId)
    || typeof sourceRecord.workspaceId !== "string" || !/^T[A-Z0-9]+$/.test(sourceRecord.workspaceId)) {
    throw new ProjectionError("invalid_request", "Projection successor requires the same Slack DM thread root");
  }
  return {
    bindingId,
    predecessorBindingId: input.predecessorBindingId,
    accountId,
    roomId,
    threadRootEventId: root,
    peerSenderId,
  };
}
