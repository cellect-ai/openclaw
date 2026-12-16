import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";

export type CronCreatorAuthorityGrant = Readonly<{
  runId: string;
  token: string;
}>;

export type CronAuthenticatedChannelRequester = {
  version: 1;
  channel: string;
  accountId: string;
  senderId: string;
};

export type CronManagementEntitlement = Readonly<{
  source: "operator" | "channel-owner";
}>;

export type CronCreatorAuthorityRunScope = {
  readonly runId: string;
  readonly callerOrigin: CronScheduledToolCallerOrigin;
  readonly signal: AbortSignal;
  readonly grantTokens: Set<string>;
  readonly managementEntitlement?: CronManagementEntitlement;
  /** Separately admitted channel-owner identity, not implied by automation management rights. */
  readonly requesterOwner?: Readonly<{
    isCurrent: () => boolean;
    senderId?: string;
    channel?: string;
    accountId?: string;
    sourceTurnId?: string;
    chatId?: string;
    eventId?: string;
  }>;
  readonly personalProfileId?: string;
  readonly personalEditsOnly?: true;
  readonly callerScopedCreation?: true;
  readonly isCurrent?: () => boolean;
  active: boolean;
  abort: () => void;
};

export type CronCreatorAuthorityCapability = CronCreatorAuthorityRunScope;
