import type { WebClient } from "@slack/web-api";
import { isBoundSourceReply } from "../bound-source-reply-mark.js";
import { isSlackFiChatPointer } from "./fi-chat-pointer.js";
import { hydrateSlackProjectionNames } from "./projection-actor.js";
import { slackProjectionContent } from "./projection-content.js";
import { createProjectionDeadline } from "./projection-deadline.js";

/** Complete, account-authorized source snapshot; partial pagination never grants access. */
export async function readSlackThreadSnapshot(
  client: WebClient,
  workspaceId: string,
  channelId: string,
  rootMessageId: string,
) {
  const channel = await readSlackProjectionChannel(client, workspaceId, channelId);
  return channel.readThread(rootMessageId);
}

/** One bounded sweep scope; roster is never cached across background sweeps. */
export async function readSlackProjectionChannel(
  client: WebClient,
  workspaceId: string,
  channelId: string,
  /** Every Claw bot user in the workspace; a channel can hold several. */
  clawBotUserIds: Iterable<string> = [],
) {
  const read = createProjectionDeadline();
  if (!/^T[A-Z0-9]+$/.test(workspaceId) || !/^[CG][A-Z0-9]+$/.test(channelId)) {
    throw new Error("Invalid Slack thread identity");
  }
  const identity = await read(() => client.auth.test());
  if (!identity.ok || identity.team_id !== workspaceId) {
    throw new Error("Slack reader workspace mismatch");
  }
  const memberSenderIds: string[] = [];
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await read(() =>
      client.conversations.members({ channel: channelId, limit: 200, cursor }),
    );
    if (!page.ok || !Array.isArray(page.members)) {
      throw new Error("Slack membership unavailable");
    }
    memberSenderIds.push(...page.members);
    cursor = page.response_metadata?.next_cursor?.trim() || undefined;
    if (cursor && cursors.has(cursor)) {
      throw new Error("Slack membership pagination incomplete");
    }
    if (cursor) {
      cursors.add(cursor);
    }
  } while (cursor);
  const source = { workspaceId, channelId, memberSenderIds: [...new Set(memberSenderIds)] };
  const readThreadPages = async function* (rootMessageId: string) {
    if (!/^\d+\.\d+$/.test(rootMessageId)) {
      throw new Error("Invalid Slack thread identity");
    }
    const seenCursors = new Set<string>();
    let replyCursor: string | undefined;
    do {
      const page = await read(() =>
        client.conversations.replies({
          channel: channelId,
          ts: rootMessageId,
          limit: 100,
          cursor: replyCursor,
          include_all_metadata: true,
        }),
      );
      if (!page.ok || !Array.isArray(page.messages)) {
        throw new Error("Slack thread unavailable");
      }
      replyCursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if ((page.has_more && !replyCursor) || (replyCursor && seenCursors.has(replyCursor))) {
        throw new Error("Slack thread pagination incomplete");
      }
      if (replyCursor) {
        seenCursors.add(replyCursor);
      }
      yield page.messages;
    } while (replyCursor);
  };
  const clawUsers = new Set([...clawBotUserIds, identity.user_id].filter(Boolean) as string[]);
  const readerBotId = identity.bot_id;
  const mentionsClaw = (text: string) =>
    [...clawUsers].some((id) => text.includes(`<@${id}>`) || text.includes(`<@${id}|`));
  const involvesClaw = (message: {
    ts?: string;
    thread_ts?: string;
    user?: string;
    bot_id?: string;
    text?: string;
    reply_count?: number;
    reply_users?: string[];
  }) => {
    // A reply broadcast to the channel is part of its thread, not a new root.
    if (message.thread_ts && message.thread_ts !== message.ts) {
      return false;
    }
    const authored =
      Boolean(readerBotId && message.bot_id === readerBotId) ||
      Boolean(message.user && clawUsers.has(message.user));
    return (
      (authored && (message.reply_count ?? 0) > 0) ||
      Boolean(message.reply_users?.some((id) => clawUsers.has(id))) ||
      mentionsClaw(message.text ?? "")
    );
  };
  return {
    ...source,
    readHistoryPage: async (historyCursor?: string) => {
      const page = await read(() =>
        client.conversations.history({ channel: channelId, limit: 100, cursor: historyCursor }),
      );
      if (!page.ok || !Array.isArray(page.messages)) {
        throw new Error("Slack channel history unavailable");
      }
      const nextCursor = page.response_metadata?.next_cursor?.trim() || undefined;
      if ((page.has_more && !nextCursor) || (nextCursor && nextCursor === historyCursor)) {
        throw new Error("Incomplete Slack channel history pagination");
      }
      // Only conversations a Claw bot is part of are projected: one was
      // mentioned in the root, replied in the thread, or wrote a root someone
      // answered.
      // A bot post nobody replied to (a notification) is not a conversation;
      // human-only threads and other apps' posts stay in Slack.
      return {
        roots: page.messages.flatMap((message) =>
          message.ts && involvesClaw(message) ? [message.ts] : [],
        ),
        nextCursor,
      };
    },
    hasThreadMessage: async (rootMessageId: string, sourceMessageId: string) => {
      let firstPage = true;
      for await (const messages of readThreadPages(rootMessageId)) {
        if (firstPage) {
          const root = messages[0];
          if (root?.ts !== rootMessageId || (root.thread_ts && root.thread_ts !== rootMessageId)) {
            return false;
          }
          firstPage = false;
        }
        if (
          messages.some(
            (message) =>
              message.ts === sourceMessageId &&
              (message.ts === rootMessageId || message.thread_ts === rootMessageId),
          )
        ) {
          return true;
        }
      }
      return false;
    },
    readThread: async (rootMessageId: string) => {
      const messages: Array<{
        messageId: string;
        senderId: string;
        content: string;
        bot: boolean;
      }> = [];
      for await (const page of readThreadPages(rootMessageId)) {
        for (const message of page) {
          if (isSlackFiChatPointer(message) || isBoundSourceReply(message)) {
            continue;
          }
          if (message.ts && message.user && typeof message.text === "string") {
            messages.push({
              messageId: message.ts,
              senderId: message.user,
              content: slackProjectionContent(message),
              bot: Boolean(message.bot_id),
            });
          }
        }
      }
      return {
        workspaceId,
        channelId,
        rootMessageId,
        memberSenderIds: [...new Set(memberSenderIds)],
        messages: await hydrateSlackProjectionNames(client, workspaceId, messages, read),
      };
    },
  };
}
