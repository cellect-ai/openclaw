import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import type { Delegation, DelegationTurn, ResolvedPluginConfig } from "./fi-delegation.js";

/** A current requester observation from the native run owner, not a credential
 * or a grant. Transports must re-observe it at dispatch and ask Fi for current
 * authorization; retaining this value does not extend the originating run. */
export type ProvenRequester = {
  connection: ResolvedPluginConfig;
  body:
    | { requesterSenderId: string }
    | { requesterMatrixUserId: string }
    | { requesterEmail: string };
  /** The admitted Matrix event a mint for this requester is for, when there is one. */
  turn?: DelegationTurn;
  /** The named person in a recertified Slack operator grant. */
  expectedSlackRequesterEmail?: string;
};

type RequesterProofContext = Pick<
  OpenClawPluginToolContext,
  | "runId"
  | "agentId"
  | "sessionKey"
  | "messageChannel"
  | "requesterSenderId"
  | "agentAccountId"
  | "hookSourceLockCapability"
  | "hookMailWakeSessionKey"
  | "hostMailWakeEnvironment"
  | "hostHookFiEnvironment"
>;

export type RequesterProofReader = (context: RequesterProofContext) => ProvenRequester | undefined;

const REQUESTER_EMAIL = /^[^\s@<>"'`]{1,64}@[^\s@<>"'`]{1,190}$/;

/**
 * The requester email Fi resolved for this mint, only when it is a plain
 * address and the same as the delegated user. Never taken from the model,
 * the channel or a profile; absent on older Fi, and then there is none.
 */
export function mintedRequesterEmail(
  delegation: Pick<Partial<Delegation>, "user" | "requester"> | null | undefined,
): string | undefined {
  const email = delegation?.requester?.email;
  const userEmail = delegation?.user?.email;
  if (typeof email !== "string" || !REQUESTER_EMAIL.test(email) || typeof userEmail !== "string") {
    return undefined;
  }
  return email.toLowerCase() === userEmail.trim().toLowerCase() ? email : undefined;
}

/** The turn line a Fi mail wake already carries, for a turn whose requester Fi just resolved. */
export function requesterContextLine(email: string): string {
  return `Fi requester: ${email}. This turn acts as that member. Use --actor ${email} only when the installed command schema accepts or requires it.`;
}

/** A user turn whose requester Fi did not confirm: an earlier turn's line is not this one's. */
export const REQUESTER_UNCONFIRMED_LINE =
  "Fi requester: not confirmed for this turn. A Fi requester line from an earlier turn belongs to that turn and may name someone else: never reuse it. If a command needs --actor, resolve this turn's requester through an admitted requester-bound tool; if none confirms it, report the unresolved requester.";
