import type { WebClient } from "@slack/web-api";
import type { SlackIngressTurnLifecycle } from "./ingress.types.js";
import type { SlackMessageHandler } from "./message-handler.js";
import { readSlackProjectionChannel } from "./thread-snapshot.js";

type OperatorSlackRoute = {
  accountId: string;
  workspaceId: string;
  channelId: string;
  threadTs: string;
  sourceTs: string;
  requesterSlackUserId: string;
};

export type SlackOperatorIngress = OperatorSlackRoute & {
  grantId: string;
  actorEmail: string;
  requesterEmail: string;
  agentId: string;
  issuedAt: number;
  expiresAt: number;
  message: string;
  authority: {
    version: 1;
    orgId: string;
    environment: string;
    signature: string;
    messageSha256: string;
  };
};

const timeStamp = /^\d{10,}\.\d{6}$/;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class SlackOperatorTurnAuthorizationError extends Error {}

export function parseOperatorSlackRoute(input: unknown): OperatorSlackRoute | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const { accountId, workspaceId, channelId, threadTs, sourceTs, requesterSlackUserId } =
    input as Record<string, unknown>;
  if (
    typeof accountId !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(accountId) ||
    typeof workspaceId !== "string" ||
    !/^T[A-Z0-9]{8,20}$/.test(workspaceId) ||
    typeof channelId !== "string" ||
    !/^[CG][A-Z0-9]{8,20}$/.test(channelId) ||
    typeof threadTs !== "string" ||
    !timeStamp.test(threadTs) ||
    typeof sourceTs !== "string" ||
    !timeStamp.test(sourceTs) ||
    typeof requesterSlackUserId !== "string" ||
    !/^[UW][A-Z0-9]{8,20}$/.test(requesterSlackUserId)
  ) {
    return null;
  }
  return { accountId, workspaceId, channelId, threadTs, sourceTs, requesterSlackUserId };
}

export function parseSlackOperatorIngress(input: unknown): SlackOperatorIngress | null {
  const route = parseOperatorSlackRoute(input);
  if (!route) {
    return null;
  }
  const { grantId, actorEmail, requesterEmail, agentId, issuedAt, expiresAt, message, authority } =
    input as Record<string, unknown>;
  if (
    typeof grantId !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(grantId) ||
    typeof actorEmail !== "string" ||
    !email.test(actorEmail) ||
    typeof requesterEmail !== "string" ||
    !email.test(requesterEmail) ||
    typeof agentId !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(agentId) ||
    typeof issuedAt !== "number" ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt <= 0 ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= issuedAt ||
    typeof message !== "string" ||
    !message.trim() ||
    message.length > 8000 ||
    !authority ||
    typeof authority !== "object" ||
    Array.isArray(authority)
  ) {
    return null;
  }
  const { version, orgId, environment, signature, messageSha256 } = authority as Record<
    string,
    unknown
  >;
  if (
    version !== 1 ||
    typeof orgId !== "string" ||
    typeof environment !== "string" ||
    typeof signature !== "string" ||
    typeof messageSha256 !== "string"
  ) {
    return null;
  }
  return {
    ...route,
    grantId,
    actorEmail,
    requesterEmail,
    agentId,
    issuedAt,
    expiresAt,
    message,
    authority: { version, orgId, environment, signature, messageSha256 },
  };
}

export function createSlackOperatorTurnRuntime(params: {
  accountId: string;
  workspaceId: string;
  botUserId: string;
  readClient: WebClient;
  handleSlackMessage: SlackMessageHandler;
  enqueue: (turn: SlackOperatorIngress) => Promise<void>;
  assertAgentBinding: (agentId: string) => Promise<void>;
  authorize: (turn: SlackOperatorIngress, sessionKey: string) => Promise<boolean>;
}) {
  const readChannel = async (route: OperatorSlackRoute) => {
    if (route.accountId !== params.accountId || route.workspaceId !== params.workspaceId) {
      throw new Error("Slack operator turn account or workspace mismatch");
    }
    const channel = await readSlackProjectionChannel(
      params.readClient,
      route.workspaceId,
      route.channelId,
    );
    if (
      route.requesterSlackUserId === params.botUserId ||
      !channel.memberSenderIds.includes(route.requesterSlackUserId) ||
      !channel.memberSenderIds.includes(params.botUserId)
    ) {
      throw new SlackOperatorTurnAuthorizationError(
        "Slack operator turn requires the requester and bot in the source channel",
      );
    }
    const requester = await params.readClient.users.info({ user: route.requesterSlackUserId });
    if (
      !requester.ok ||
      requester.user?.id !== route.requesterSlackUserId ||
      requester.user.deleted ||
      requester.user.is_bot ||
      requester.user.is_app_user
    ) {
      throw new SlackOperatorTurnAuthorizationError(
        "Slack operator turn requester is not an active Slack member",
      );
    }
    return channel;
  };
  const preflight = async (route: OperatorSlackRoute) => {
    const channel = await readChannel(route);
    if (!(await channel.hasThreadMessage(route.threadTs, route.sourceTs))) {
      throw new Error("Slack operator turn source message is not in the specified thread");
    }
    return route;
  };
  const enqueue = async (turn: SlackOperatorIngress) => {
    await params.assertAgentBinding(turn.agentId);
    if (Date.now() >= turn.expiresAt) {
      throw new Error("Slack operator turn expired");
    }
    await params.enqueue(turn);
  };
  const dispatch = async (turn: SlackOperatorIngress, lifecycle: SlackIngressTurnLifecycle) => {
    if (Date.now() >= turn.expiresAt) {
      throw new SlackOperatorTurnAuthorizationError("Slack operator turn expired before dispatch");
    }
    const channel = await params.readClient.conversations.info({ channel: turn.channelId });
    if (
      !channel.ok ||
      channel.channel?.id !== turn.channelId ||
      channel.channel.is_im ||
      channel.channel.is_mpim
    ) {
      throw new Error("Slack operator turn channel identity is unavailable");
    }
    lifecycle.abortSignal?.throwIfAborted();
    await params.handleSlackMessage(
      {
        type: "message",
        channel: turn.channelId,
        channel_type: channel.channel.is_private ? "group" : "channel",
        team: turn.workspaceId,
        user: turn.requesterSlackUserId,
        // This dispatch identity belongs to Fi, not a published Slack message.
        ts: `operator:${turn.grantId}`,
        thread_ts: turn.threadTs,
        text: `Audited Fi operator request ${turn.grantId} from ${turn.actorEmail} for ${turn.requesterEmail}. Slack source message: ${turn.sourceTs}.\n\n${turn.message}`,
      },
      {
        source: "app_mention",
        wasMentioned: true,
        senderAuthentication: "verified",
        turnAdoptionLifecycle: lifecycle,
        awaitDispatch: true,
        operatorTurn: {
          agentId: turn.agentId,
          sourceTs: turn.sourceTs,
          threadTs: turn.threadTs,
          authorize: async (sessionKey) => {
            if (Date.now() >= turn.expiresAt) {
              throw new SlackOperatorTurnAuthorizationError(
                "Slack operator turn expired before dispatch",
              );
            }
            await params.assertAgentBinding(turn.agentId);
            await readChannel(turn);
            lifecycle.abortSignal?.throwIfAborted();
            if (!(await params.authorize(turn, sessionKey))) {
              throw new SlackOperatorTurnAuthorizationError(
                "Fi operator turn authorization is no longer valid",
              );
            }
          },
        },
      },
    );
  };
  return { preflight, enqueue, dispatch };
}
