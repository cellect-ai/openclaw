import type { ConversationsRepliesResponse, WebClient as SlackWebClient } from "@slack/web-api";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  asDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "openclaw/plugin-sdk/number-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  asOptionalRecord,
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { formatSlackFileReferenceList } from "../file-reference.js";
import type { SlackAttachment, SlackFile } from "../types.js";
import {
  formatSlackForwardedMessage,
  hasSlackTableBlock,
  isSlackUnfurlAttachment,
  resolveSlackBlocksText,
  resolveSlackMessageText as resolveSharedSlackMessageText,
} from "./block-text.js";
import { resolveSlackTimestampMs } from "./message-handler/timestamp.js";

export type SlackThreadStarter = {
  text: string;
  deleted?: true;
  userId?: string;
  botId?: string;
  ts?: string;
  files?: SlackFile[];
  attachments?: SlackAttachment[];
};

const deletedThreadStarter: SlackThreadStarter = { text: "", deleted: true };

type SlackThreadStarterCacheEntry = {
  value: SlackThreadStarter | null;
  pending?: Promise<SlackThreadStarter | null>;
  expiresAt: number;
};

const THREAD_STARTER_CACHE = new Map<string, SlackThreadStarterCacheEntry>();
const THREAD_STARTER_CACHE_TTL_MS = 6 * 60 * 60_000;
const THREAD_STARTER_CACHE_MAX = 2000;

type SlackThreadStarterKey = {
  channelId: string;
  threadTs: string;
  workspaceScope: { accountId: string; teamId: string };
};

type SlackThreadStarterInvalidationKey = {
  channelId: string;
  workspaceScope: { accountId: string; teamId: string };
  deleted?: boolean;
} & ({ messageTs: string; threadTs?: string } | { threadTs: string; messageTs?: string });

function threadStarterCacheKey(params: SlackThreadStarterKey): string {
  return JSON.stringify([
    params.workspaceScope.accountId,
    params.workspaceScope.teamId,
    params.channelId,
    params.threadTs,
  ]);
}

/** An authorized edit/delete invalidates only the original message's root slot. */
export function invalidateSlackThreadStarter(params: SlackThreadStarterInvalidationKey): void {
  const threadTs = params.messageTs ?? params.threadTs;
  if (!threadTs) {
    return;
  }
  const cacheKey = threadStarterCacheKey({
    channelId: params.channelId,
    threadTs,
    workspaceScope: params.workspaceScope,
  });
  THREAD_STARTER_CACHE.delete(cacheKey);
  if (params.deleted) {
    const expiresAt = resolveExpiresAtMsFromDurationMs(THREAD_STARTER_CACHE_TTL_MS);
    if (expiresAt !== undefined) {
      THREAD_STARTER_CACHE.set(cacheKey, {
        value: deletedThreadStarter,
        expiresAt,
      });
      evictThreadStarterCache();
    }
  }
}

function evictThreadStarterCache(): void {
  const now = asDateTimestampMs(Date.now());
  if (now === undefined) {
    THREAD_STARTER_CACHE.clear();
    return;
  }
  for (const [cacheKey, entry] of THREAD_STARTER_CACHE.entries()) {
    if (asDateTimestampMs(entry.expiresAt) === undefined || entry.expiresAt <= now) {
      THREAD_STARTER_CACHE.delete(cacheKey);
    }
  }
  pruneMapToMaxSize(THREAD_STARTER_CACHE, THREAD_STARTER_CACHE_MAX);
}

function formatSlackFilePlaceholder(files: SlackFile[] | undefined): string {
  return `[attached: ${formatSlackFileReferenceList(files)}]`;
}

function pushUniqueText(
  parts: string[],
  value: string | undefined,
  options: { preserveWhitespace?: boolean } = {},
): void {
  const text = options.preserveWhitespace
    ? readNonBlankString(value)
    : normalizeOptionalString(value);
  if (text && !parts.includes(text)) {
    parts.push(text);
  }
}

function resolveSlackAttachmentFallbackText(
  attachments: SlackAttachment[] | undefined,
): string | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return undefined;
  }

  const result: string[] = [];
  for (const attachment of attachments) {
    const forwarded = attachment.is_share === true;
    const parts: string[] = forwarded ? [] : result;
    const excludeTableBlocks = isSlackUnfurlAttachment(attachment);
    const fallbackBlocks = (blocks: unknown[] | undefined) =>
      excludeTableBlocks ? blocks?.filter((block) => !hasSlackTableBlock([block])) : blocks;
    pushUniqueText(parts, attachment.pretext);
    pushUniqueText(parts, attachment.title);
    pushUniqueText(parts, attachment.text);
    const isTablePlaceholder =
      hasSlackTableBlock(attachment.blocks) &&
      normalizeOptionalString(attachment.fallback) === "[no preview available]";
    if (!isTablePlaceholder) {
      pushUniqueText(parts, attachment.fallback);
    }
    for (const field of attachment.fields ?? []) {
      pushUniqueText(parts, field.title);
      pushUniqueText(parts, field.value);
    }
    pushUniqueText(parts, resolveSlackBlocksText(fallbackBlocks(attachment.blocks))?.text, {
      preserveWhitespace: true,
    });
    pushUniqueText(parts, resolveSlackBlocksText(fallbackBlocks(attachment.message_blocks))?.text, {
      preserveWhitespace: true,
    });
    if (forwarded && parts.length > 0) {
      result.push(formatSlackForwardedMessage(parts.join("\n"), attachment.author_name));
    }
  }
  return result.length > 0 ? result.join("\n") : undefined;
}

function resolveSlackMessageText(
  message: {
    text?: string;
    blocks?: unknown[];
    attachments?: SlackAttachment[];
  },
  readText = normalizeOptionalString,
): string | undefined {
  const primaryText = readText(message.text);
  const messageText =
    primaryText ??
    resolveSlackAttachmentFallbackText(message.attachments) ??
    (message.attachments?.some(
      (attachment) =>
        attachment.is_share === true &&
        (normalizeOptionalString(attachment.image_url) || attachment.files?.length),
    )
      ? "[Slack media attachment]"
      : undefined);
  const renderedText = resolveSharedSlackMessageText(
    { text: messageText, blocks: message.blocks },
    { preserveMessageTextWhitespace: true },
  );
  const forwardedText = primaryText
    ? resolveSlackAttachmentFallbackText(
        message.attachments?.filter((attachment) => attachment.is_share === true),
      )
    : undefined;
  return resolveSharedSlackMessageText(
    {
      text: [renderedText, forwardedText].filter(Boolean).join("\n"),
      attachments: message.attachments,
    },
    { preserveMessageTextWhitespace: true },
  );
}

export async function resolveSlackThreadStarter(
  params: SlackThreadStarterKey & {
    client: SlackWebClient;
    refresh?: boolean;
    signal?: AbortSignal;
  },
): Promise<SlackThreadStarter | null> {
  params.signal?.throwIfAborted();
  evictThreadStarterCache();
  const cacheKey = threadStarterCacheKey(params);
  const cached = THREAD_STARTER_CACHE.get(cacheKey);
  if (cached && !params.refresh) {
    const now = asDateTimestampMs(Date.now());
    if (now !== undefined && cached.expiresAt > now) {
      const value = cached.pending
        ? await racePromiseWithAbortSignal(cached.pending, params.signal, (signal) => {
            if (THREAD_STARTER_CACHE.get(cacheKey) === cached) {
              THREAD_STARTER_CACHE.delete(cacheKey);
            }
            return signal.reason;
          })
        : cached.value;
      return THREAD_STARTER_CACHE.get(cacheKey) === cached ? value : null;
    }
    THREAD_STARTER_CACHE.delete(cacheKey);
  }
  // The slot itself owns the read. A refresh, invalidation or eviction retires
  // it, so an older awaited response can neither return nor reinstall stale text.
  const owner: SlackThreadStarterCacheEntry = {
    value: null,
    expiresAt: resolveExpiresAtMsFromDurationMs(THREAD_STARTER_CACHE_TTL_MS) ?? 0,
  };
  THREAD_STARTER_CACHE.set(cacheKey, owner);
  evictThreadStarterCache();
  const pending = (async (): Promise<SlackThreadStarter | null> => {
    try {
      const response = await params.client.conversations.replies({
        channel: params.channelId,
        ts: params.threadTs,
        limit: 1,
        inclusive: true,
      });
      if (THREAD_STARTER_CACHE.get(cacheKey) !== owner) {
        return null;
      }
      const message = response?.messages?.[0];
      const isTombstone =
        message?.ts === params.threadTs && asOptionalRecord(message)?.subtype === "tombstone";
      const text = message ? resolveSlackMessageText(message) : undefined;
      const files = message?.files?.length ? message.files : undefined;
      if (!message || message.ts !== params.threadTs || (!isTombstone && !text && !files)) {
        THREAD_STARTER_CACHE.delete(cacheKey);
        return null;
      }
      const starter: SlackThreadStarter = isTombstone
        ? deletedThreadStarter
        : {
            text: text || formatSlackFilePlaceholder(files),
            userId: message.user,
            botId: message.bot_id,
            ts: message.ts,
            files,
            attachments: message.attachments,
          };
      const expiresAt = resolveExpiresAtMsFromDurationMs(THREAD_STARTER_CACHE_TTL_MS);
      if (expiresAt !== undefined) {
        owner.value = starter;
        owner.expiresAt = expiresAt;
        delete owner.pending;
        evictThreadStarterCache();
      }
      return THREAD_STARTER_CACHE.get(cacheKey) === owner ? starter : null;
    } catch (err) {
      if (THREAD_STARTER_CACHE.get(cacheKey) === owner) {
        THREAD_STARTER_CACHE.delete(cacheKey);
      }
      if (!params.signal?.aborted) {
        logVerbose(
          `slack thread starter fetch failed channel=${params.channelId} ts=${params.threadTs}: ${formatErrorMessage(err)}`,
        );
      }
      return null;
    }
  })();
  owner.pending = pending;
  const value = await racePromiseWithAbortSignal(pending, params.signal, (signal) => {
    if (THREAD_STARTER_CACHE.get(cacheKey) === owner) {
      THREAD_STARTER_CACHE.delete(cacheKey);
    }
    return signal.reason;
  });
  return THREAD_STARTER_CACHE.get(cacheKey) === owner ? value : null;
}

type SlackRepliesPageMessage = NonNullable<ConversationsRepliesResponse["messages"]>[number];

const SLACK_THREAD_HISTORY_MAX_PAGES = 3;

function isSlackTimestampBefore(candidate: string | undefined, current: string): boolean {
  const parse = (value: string | undefined): [seconds: bigint, fraction: string] | null => {
    const match = value?.trim().match(/^(\d+)(?:\.(\d+))?$/u);
    const seconds = match?.[1];
    return seconds ? [BigInt(seconds), match[2] ?? ""] : null;
  };
  const candidateParts = parse(candidate);
  const currentParts = parse(current);
  if (!candidateParts || !currentParts) {
    return false;
  }
  if (candidateParts[0] !== currentParts[0]) {
    return candidateParts[0] < currentParts[0];
  }
  const fractionLength = Math.max(candidateParts[1].length, currentParts[1].length);
  return (
    candidateParts[1].padEnd(fractionLength, "0") < currentParts[1].padEnd(fractionLength, "0")
  );
}

/**
 * Checks whether an earlier human reply in a Slack thread matches an authority
 * predicate. This is an admission check, so failures and overlong threads fail
 * closed instead of inferring authority from model-visible transcript text.
 */
export async function hasSlackThreadReplyMatchingUser(params: {
  channelId: string;
  threadTs: string;
  client: SlackWebClient;
  currentMessageTs?: string;
  matchesUser: (userId: string) => boolean;
}): Promise<boolean> {
  const fetchLimit = 200;
  let cursor: string | undefined;
  let pagesFetched = 0;
  try {
    do {
      pagesFetched += 1;
      const response = (await params.client.conversations.replies({
        channel: params.channelId,
        ts: params.threadTs,
        limit: fetchLimit,
        inclusive: true,
        ...(cursor ? { cursor } : {}),
      })) as ConversationsRepliesResponse; // SAFETY: Slack replies are narrowed to optional fields read below.

      for (const message of response.messages ?? []) {
        const isEarlierMessage = params.currentMessageTs
          ? isSlackTimestampBefore(message.ts, params.currentMessageTs)
          : true;
        if (
          isEarlierMessage &&
          typeof message.user === "string" &&
          params.matchesUser(message.user)
        ) {
          return true;
        }
      }

      const next = response.response_metadata?.next_cursor;
      cursor = typeof next === "string" && next.trim().length > 0 ? next.trim() : undefined;
    } while (cursor && pagesFetched < SLACK_THREAD_HISTORY_MAX_PAGES);

    if (cursor) {
      logVerbose(
        `slack thread authority scan capped channel=${params.channelId} ts=${params.threadTs} pages=${SLACK_THREAD_HISTORY_MAX_PAGES}`,
      );
    }
    return false;
  } catch (err) {
    logVerbose(
      `slack thread authority scan failed channel=${params.channelId} ts=${params.threadTs}: ${formatErrorMessage(err)}`,
    );
    return false;
  }
}

function toSlackHistoryMessage(message: SlackRepliesPageMessage, text: string | undefined) {
  return {
    text: text ?? formatSlackFilePlaceholder(message.files),
    userId: message.user,
    botId: message.bot_id,
    ts: message.ts,
    files: message.files,
    attachments: message.attachments,
  };
}

export async function resolveSlackThreadHistory(params: {
  channelId: string;
  threadTs: string;
  client: SlackWebClient;
  currentMessageTs?: string;
  limit?: number;
  oldest?: string;
  excludedMessageIds?: ReadonlySet<string>;
  onOmission?: (reason: string) => void;
  assertCurrent?: () => void;
}): Promise<SlackThreadStarter[]> {
  const maxMessages = params.limit ?? 20;
  if (!Number.isFinite(maxMessages) || maxMessages <= 0) {
    return [];
  }

  const currentMessageTs =
    resolveSlackTimestampMs(params.currentMessageTs) === undefined
      ? undefined
      : params.currentMessageTs;
  const fetchLimit = 200;
  const retained: Array<[message: SlackRepliesPageMessage, text: string | undefined]> = [];
  let cursor: string | undefined;
  let pagesFetched = 0;

  try {
    do {
      pagesFetched += 1;
      params.assertCurrent?.();
      const response = await params.client.conversations.replies({
        channel: params.channelId,
        ts: params.threadTs,
        limit: fetchLimit,
        inclusive: false,
        ...(currentMessageTs ? { latest: currentMessageTs } : {}),
        ...(params.oldest ? { oldest: params.oldest } : {}),
        ...(cursor ? { cursor } : {}),
      });
      params.assertCurrent?.();

      for (const msg of response.messages ?? []) {
        const timestamp = resolveSlackTimestampMs(msg.ts);
        const text = resolveSlackMessageText(msg, readNonBlankString);
        if (!text && !msg.files?.length) {
          continue;
        }
        if (
          !msg.ts ||
          msg.ts === currentMessageTs ||
          (currentMessageTs &&
            timestamp !== undefined &&
            Number(msg.ts) >= Number(currentMessageTs)) ||
          (params.oldest && (timestamp === undefined || Number(msg.ts) <= Number(params.oldest))) ||
          params.excludedMessageIds?.has(msg.ts)
        ) {
          continue;
        }
        if (retained.some(([entry]) => entry.ts === msg.ts)) {
          continue;
        }
        retained.push([msg, text]);
      }
      if (retained.length > maxMessages) {
        retained.splice(0, retained.length - maxMessages);
      }

      cursor = normalizeOptionalString(response.response_metadata?.next_cursor);
      if (response.has_more && !cursor) {
        params.onOmission?.("Slack returned an incomplete thread page without a cursor");
        return [];
      }
    } while (cursor && pagesFetched < SLACK_THREAD_HISTORY_MAX_PAGES);

    if (cursor) {
      logVerbose(
        `slack thread history capped channel=${params.channelId} ts=${params.threadTs} pages=${SLACK_THREAD_HISTORY_MAX_PAGES}`,
      );
      params.onOmission?.("Slack thread exceeds the three-page automatic history budget");
      return [];
    }

    return retained.map(([message, text]) => toSlackHistoryMessage(message, text));
  } catch (err) {
    params.assertCurrent?.();
    params.onOmission?.(formatErrorMessage(err));
    logVerbose(
      `slack thread history fetch failed channel=${params.channelId} ts=${params.threadTs}: ${formatErrorMessage(err)}`,
    );
    return [];
  }
}

export async function resolveSlackChannelHistory(params: {
  channelId: string;
  client: SlackWebClient;
  currentMessageTs: string;
  oldest?: string;
  excludedMessageIds: ReadonlySet<string>;
  limit: number;
  assertCurrent?: () => void;
}): Promise<SlackThreadStarter[]> {
  if (!Number.isFinite(params.limit) || params.limit <= 0) {
    return [];
  }
  const messages: SlackThreadStarter[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let scanned = 0;
  const maxPages = Math.ceil(params.limit / 200);
  for (let page = 0; page < maxPages; page += 1) {
    params.assertCurrent?.();
    const response = await params.client.conversations.history({
      channel: params.channelId,
      latest: params.currentMessageTs,
      ...(params.oldest ? { oldest: params.oldest } : {}),
      inclusive: false,
      limit: Math.min(200, params.limit - scanned),
      ...(cursor ? { cursor } : {}),
    });
    params.assertCurrent?.();
    for (const message of response.messages ?? []) {
      scanned += 1;
      if (
        !message.ts ||
        Number(message.ts) >= Number(params.currentMessageTs) ||
        (params.oldest && Number(message.ts) <= Number(params.oldest)) ||
        params.excludedMessageIds.has(message.ts) ||
        seen.has(message.ts)
      ) {
        continue;
      }
      seen.add(message.ts);
      const text = resolveSlackMessageText(message);
      if (!text && !message.files?.length) {
        continue;
      }
      messages.push(toSlackHistoryMessage(message, text));
    }
    cursor = response.response_metadata?.next_cursor?.trim() || undefined;
    if (!cursor || scanned >= params.limit) {
      break;
    }
  }
  // oxlint-disable-next-line unicorn/no-array-reverse -- slice creates a private array.
  return messages.slice(0, params.limit).reverse();
}
