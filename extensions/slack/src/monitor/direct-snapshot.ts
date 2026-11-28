import type { WebClient } from "@slack/web-api";
import { isSlackFiChatPointer } from "./fi-chat-pointer.js";
import { hydrateSlackProjectionNames } from "./projection-actor.js";
import { slackProjectionContent } from "./projection-content.js";
import { createProjectionDeadline } from "./projection-deadline.js";

type Message = {
  ts?: string;
  user?: string;
  text?: string;
  bot_id?: string;
  reply_count?: number;
  metadata?: { event_type?: string };
};
type Page = {
  ok?: boolean;
  messages?: Message[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
};

/** Slack refused this DM because the user or channel cannot exist. Retrying will not help. */
export class SlackDirectIdentityRejected extends Error {
  override readonly name = "SlackDirectIdentityRejected";
}

const PERMANENT_DM_ERRORS = new Set([
  "user_not_found",
  "users_not_found",
  "channel_not_found",
  "cannot_dm_bot",
  "account_inactive",
  "user_disabled",
]);

function slackErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("data" in error)) return undefined;
  const data = (error as { data?: { error?: unknown } }).data;
  return typeof data?.error === "string" ? data.error : undefined;
}

/**
 * The bot's own IM with this peer. `conversations.open` does not send a message
 * and returns the existing channel when one already exists.
 */
export async function openSlackDirectSnapshot(
  client: WebClient,
  workspaceId: string,
  peerSenderId: string,
) {
  if (!/^T[A-Z0-9]+$/.test(workspaceId) || !/^[UW][A-Z0-9]+$/.test(peerSenderId)) {
    throw new SlackDirectIdentityRejected("Invalid Slack direct identity");
  }
  let opened: { ok?: boolean; error?: string; channel?: { id?: string } };
  try {
    opened = await client.conversations.open({ users: peerSenderId });
  } catch (error) {
    const code = slackErrorCode(error);
    if (code && PERMANENT_DM_ERRORS.has(code)) {
      throw new SlackDirectIdentityRejected("Slack DM channel unavailable");
    }
    throw error;
  }
  const channelId = opened.ok ? opened.channel?.id : undefined;
  if (!channelId || !/^D[A-Z0-9]+$/.test(channelId)) {
    if (opened.error && PERMANENT_DM_ERRORS.has(opened.error)) {
      throw new SlackDirectIdentityRejected("Slack DM channel unavailable");
    }
    throw new Error("Slack DM channel unavailable");
  }
  return readSlackDirectSnapshot(client, workspaceId, channelId, peerSenderId);
}

/** Native DM identity and complete visible history, never an inferred channel roster. */
export async function readSlackDirectIdentity(
  client: WebClient,
  workspaceId: string,
  channelId: string,
  peerSenderId: string,
  read = createProjectionDeadline(),
) {
  if (
    !/^T[A-Z0-9]+$/.test(workspaceId) ||
    !/^D[A-Z0-9]+$/.test(channelId) ||
    !/^[UW][A-Z0-9]+$/.test(peerSenderId)
  ) {
    throw new Error("Invalid Slack direct identity");
  }
  const identity = await read(() => client.auth.test());
  if (!identity.ok || identity.team_id !== workspaceId) {
    throw new Error("Slack reader workspace mismatch");
  }
  const info = await read(() => client.conversations.info({ channel: channelId }));
  const channel = info.channel;
  if (
    !info.ok ||
    channel?.is_im !== true ||
    !("user" in channel) ||
    channel.user !== peerSenderId
  ) {
    throw new Error("Slack DM peer mismatch");
  }
  return { workspaceId, channelId, peerSenderId };
}

export async function readSlackDirectSnapshot(
  client: WebClient,
  workspaceId: string,
  channelId: string,
  peerSenderId: string,
) {
  const read = createProjectionDeadline();
  const directSource = await readSlackDirectIdentity(
    client,
    workspaceId,
    channelId,
    peerSenderId,
    read,
  );
  const messages = new Map<string, Message>();
  const collect = async (fetchPage: (cursor?: string) => Promise<Page>) => {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await read(() => fetchPage(cursor));
      if (!page.ok || !Array.isArray(page.messages)) {
        throw new Error("Slack DM history unavailable");
      }
      for (const message of page.messages) {
        if (message.ts) {
          messages.set(message.ts, message);
        }
      }
      if (messages.size > 1000) {
        throw new Error("Slack DM history exceeds bounded snapshot");
      }
      cursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if ((page.has_more && !cursor) || (cursor && cursors.has(cursor))) {
        throw new Error("Incomplete Slack DM pagination");
      }
      if (cursor) {
        cursors.add(cursor);
      }
    } while (cursor);
  };
  await collect((cursor) =>
    client.conversations.history({ channel: channelId, limit: 100, cursor }),
  );
  const roots = [...messages.values()].filter((message) => (message.reply_count ?? 0) > 0);
  for (const root of roots) {
    const ts = root.ts;
    if (ts) {
      await collect((cursor) =>
        client.conversations.replies({ channel: channelId, ts, limit: 100, cursor }),
      );
    }
  }
  const projected = [...messages.values()].flatMap((message) =>
    message.ts && message.user && typeof message.text === "string" && !isSlackFiChatPointer(message)
      ? [
          {
            messageId: message.ts,
            senderId: message.user,
            content: slackProjectionContent(message),
            bot: Boolean(message.bot_id),
          },
        ]
      : [],
  );
  return {
    directSource,
    messages: await hydrateSlackProjectionNames(
      client,
      workspaceId,
      projected.toSorted((left, right) => left.messageId.localeCompare(right.messageId)),
      read,
    ),
  };
}
