import type {
  ChannelStreamingConfig,
  ChannelStreamingProgressConfig,
  ReplyToMode,
} from "./types.base.js";
import type { ChannelBotLoopProtectionConfig } from "./types.bot-loop-protection.js";
import type {
  ChannelBotInteractionConfig,
  ChannelExecApprovalConfig,
  ChannelGroupDmConfig,
  ChannelReactionConfig,
  CommonChannelGroupConfig,
  CommonChannelMessagingConfig,
  MultiAccountChannelConfig,
} from "./types.channel-messaging-common.js";
import type { ChannelImplicitMentionsConfig } from "./types.implicit-mentions.js";
import type { ProviderCommandsConfig } from "./types.messages.js";
import type { SecretInput } from "./types.secrets.js";

export type SlackDmConfig = ChannelGroupDmConfig;

export type SlackChannelConfig = Omit<CommonChannelGroupConfig, "allowFrom"> & {
  requireMentionInBotThreads?: boolean;
  ignoreOtherMentions?: boolean;
  replyToMode?: ReplyToMode;
  allowBots?: boolean | "mentions";
  botLoopProtection?: ChannelBotLoopProtectionConfig;
  users?: Array<string | number>;
  /**
   * Restrict which admitted channel users may create agent requests or use
   * interactive command surfaces. Omit to preserve normal behavior; an empty
   * list makes every admitted sender context-only.
   */
  requestUsers?: Array<string | number>;
  /** Optional skill filter for this channel. */
  skills?: string[];
  /** Optional system prompt for this channel. */
  systemPrompt?: string;
  presenceEvents?: SlackPresenceEventsConfig;
};

type SlackPresenceEventsConfig = {
  mode?: "off" | "auto" | "on";
  prompt?: string;
};

export type SlackReactionNotificationMode = "off" | "own" | "all" | "allowlist";
export type SlackStreamingProgressConfig = ChannelStreamingProgressConfig & {
  style?: "card" | "compact";
  nativeTaskCards?: boolean;
};
export type SlackChannelStreamingConfig = ChannelStreamingConfig<SlackStreamingProgressConfig>;
export type SlackExecApprovalConfig = ChannelExecApprovalConfig;
export type SlackCapabilitiesConfig = string[];

export type SlackActionConfig = {
  reactions?: boolean;
  channels?: boolean;
  messages?: boolean;
  pins?: boolean;
  search?: boolean;
  permissions?: boolean;
  memberInfo?: boolean;
  channelInfo?: boolean;
  emojiList?: boolean;
};

export type SlackSlashCommandConfig = {
  enabled?: boolean;
  name?: string;
  sessionPrefix?: string;
  ephemeral?: boolean;
};

export type SlackThreadConfig = {
  historyScope?: "thread" | "channel";
  inheritParent?: boolean;
  initialHistoryLimit?: number;
};

/**
 * Coordinates unmentioned channel-thread follow-ups when more than one Slack
 * account receives the same workspace event. The first eligible account owns
 * the thread; preferred accounts win when they have both participated.
 */
export type SlackThreadOwnershipConfig = {
  /** Account IDs in descending preference order for already-participating bots. */
  preferredAccounts: string[];
};

/**
 * A trusted, operator-written prompt that an allowed user can fire by adding
 * the configured emoji to any Slack message in a channel the bot is in.
 */
export type SlackReactionTriggerConfig = {
  /** Fixed prompt; OpenClaw appends the message's channel, ts, file ids and permalink. */
  prompt: string;
  /** Users allowed to fire this trigger. Defaults to the channel's requestUsers. */
  requestUsers?: Array<string | number>;
};

export type SlackRelayConfig = {
  url?: string;
  authToken?: SecretInput;
  gatewayId?: string;
};

export type SlackAccountConfig = Omit<
  CommonChannelMessagingConfig<
    SlackCapabilitiesConfig,
    string | number,
    string,
    SlackChannelStreamingConfig
  >,
  "groupAllowFrom"
> &
  ChannelBotInteractionConfig &
  ChannelReactionConfig<SlackReactionNotificationMode, never, string, true> & {
    joinIntro?: boolean;
    /** Explicit mentions the bot will not act on (channel not allowed, sender not allowed or not a requester). */
    unansweredMentions?: {
      /** Send the requester one ephemeral notice per channel per hour. Default: true. */
      notice?: boolean;
      /** Who can help, appended to the notice (e.g. "Ask @alex for access."). */
      contact?: string;
      /** Log admitted explicit mentions with no reply after this many minutes; 0 disables. Default: 10. */
      alertAfterMinutes?: number;
      /**
       * Replay mentions that arrived while the socket was disconnected. Socket
       * Mode delivers nothing that happened while the app was away and Slack
       * never redelivers it, so without this a mention posted during a restart
       * is lost silently. Default: true.
       */
      recoverMissed?: boolean;
      /** How far back a reconnect will look for missed mentions; 0 disables. Default: 720. */
      recoverWithinMinutes?: number;
    };
    /** Reply once, in thread, when a channel message appears to contain bank details. Default: false. */
    paymentDetailWarning?: boolean;
    /** Emoji name (without colons) -> agent turn started in the reacted message's thread. */
    reactionTriggers?: Record<string, SlackReactionTriggerConfig>;
    /** @deprecated Doctor-only legacy input. */
    identity?: "bot" | "user";
    /** @deprecated Doctor-only legacy input. */
    socketMode?: {
      clientPingTimeout?: number;
      serverPingTimeout?: number;
      pingPongLoggingEnabled?: boolean;
    };
    postAs?: "bot" | "user";
    mode?: "socket" | "http" | "relay";
    relay?: SlackRelayConfig;
    signingSecret?: SecretInput;
    webhookPath?: string;
    execApprovals?: SlackExecApprovalConfig;
    commands?: ProviderCommandsConfig;
    botToken?: SecretInput;
    appToken?: SecretInput;
    userToken?: SecretInput;
    userTokenReadOnly?: boolean;
    requireMention?: boolean;
    requireMentionInBotThreads?: boolean;
    implicitMentions?: ChannelImplicitMentionsConfig;
    unfurlLinks?: boolean;
    unfurlMedia?: boolean;
    replyToModeByChatType?: Partial<Record<"direct" | "group" | "channel", ReplyToMode>>;
    thread?: SlackThreadConfig;
    presenceEvents?: SlackPresenceEventsConfig;
    actions?: SlackActionConfig;
    /**
     * Who delegated member-info lookups may resolve: only the current requester
     * ("requester", default) or any member of the account's workspace ("workspace").
     */
    memberInfoScope?: "requester" | "workspace";
    slashCommand?: SlackSlashCommandConfig;
    dm?: SlackDmConfig;
    channels?: Record<string, SlackChannelConfig>;
    typingReaction?: string;
  };

export type SlackConfig = MultiAccountChannelConfig<SlackAccountConfig> & {
  /** Cross-account owner policy for unmentioned channel-thread follow-ups. */
  threadOwnership?: SlackThreadOwnershipConfig;
};
