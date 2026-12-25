import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import {
  exchange,
  FI_ADMIN_DELEGATION_AGENT_ID,
  lookupDelegation,
  type Delegation,
  type ResolvedPluginConfig,
} from "./fi-delegation.js";
import type { ProvenRequester } from "./requester-proof.js";

/**
 * The admin agent's proven requester for this turn (the same proof its sandbox
 * commands mint with), read again at each use. Supplied only on admin-agent turns.
 */
export type AdminDeskRequester = () => ProvenRequester | undefined;

/**
 * Rooms Fi just said are not this person's admin-tier Main (a shared room, a task conversation, a room another human
 * joined), per requester, for a minute (a transient refusal of a just-created Main then clears quickly): the admin agent is offered no Desk tools and asks Fi for no private
 * token there meanwhile, instead of minting on every turn in every room.
 */
const NOT_MAIN_TTL_MS = 60_000;
const notMain = new Map<string, number>();
const notMainKey = (requester: string, roomId: string) => `${requester}\u0000${roomId}`;
export function adminDeskRoomRefused(requester: string, roomId: string, now = Date.now()): boolean {
  const key = notMainKey(requester, roomId);
  const until = notMain.get(key);
  if (until !== undefined && until <= now) notMain.delete(key);
  return until !== undefined && until > now;
}
function rememberNotMain(requester: string, roomId: string, now = Date.now()) {
  if (notMain.size > 1000) notMain.clear();
  notMain.set(notMainKey(requester, roomId), now + NOT_MAIN_TTL_MS);
}
/** Tests only. */
export function resetAdminDeskRoomRefusals() {
  notMain.clear();
}

/**
 * Owner decision 2026-12-01: an owner's or admin's Desk Main is an admin-tier
 * room, and in it the admin agent does Desk's and mail's work as the user agent
 * does in a member's Main. This is the admin agent's Matrix requester for that:
 * only an admin-agent turn whose run proved a Matrix sender. Fi decides whether
 * the room is that person's own admin-tier Main when it mints the token.
 */
export function adminDeskMatrixRequester(
  context: OpenClawPluginToolContext,
  admin: AdminDeskRequester | undefined,
): (ProvenRequester & { body: { requesterMatrixUserId: string } }) | undefined {
  if (!admin || context.agentId?.toLowerCase() !== FI_ADMIN_DELEGATION_AGENT_ID) {
    return undefined;
  }
  const proven = admin();
  return proven && "requesterMatrixUserId" in proven.body
    ? (proven as ProvenRequester & { body: { requesterMatrixUserId: string } })
    : undefined;
}

/**
 * The delegation a Desk or mail tool acts with. On the admin agent it is the
 * admin token Fi stamps private only for the person's own admin-tier Main
 * (`privateConversation` is required); anywhere else it is the Fi-user exchange.
 */
export async function exchangeDesk(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
  roomId: string | undefined,
  admin?: AdminDeskRequester,
): Promise<{ delegation: Delegation; config: ResolvedPluginConfig }> {
  if (context.agentId?.toLowerCase() !== FI_ADMIN_DELEGATION_AGENT_ID) {
    return exchange(api, context, roomId ? { privateConversation: { roomId } } : {});
  }
  const proven = adminDeskMatrixRequester(context, admin);
  const requester = proven?.body.requesterMatrixUserId;
  // The private room is the room of this turn's own event, as Fi requires; never another one.
  if (
    !proven ||
    !requester ||
    !roomId ||
    proven.turn?.roomId !== roomId ||
    adminDeskRoomRefused(requester, roomId)
  ) {
    throw new Error("Desk and mail tools need your own private Desk conversation");
  }
  let delegation: Awaited<ReturnType<typeof lookupDelegation>>;
  try {
    delegation = await lookupDelegation(proven.connection, proven.body, {
      agentId: FI_ADMIN_DELEGATION_AGENT_ID,
      privateConversation: { roomId },
      turn: proven.turn,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    if (error instanceof Error && /\(403\)/.test(error.message)) {
      rememberNotMain(requester, roomId);
      throw new Error(
        "Desk tools are only available in your private Desk Main conversation, not in task or email-bridged threads.",
        { cause: error },
      );
    }
    throw error;
  }
  if (!delegation) {
    throw new Error("The current requester is not linked to an active Fi member");
  }
  return { delegation, config: proven.connection };
}

/**
 * General (non-private-audience) admin delegation for read-only Fi GET routes
 * outside the requester's private Desk Main (e.g. task/email-bridged threads).
 * Personal `mail-agent/...` reads must continue using `exchangeDesk`.
 */
export async function exchangeAdminRead(
  context: OpenClawPluginToolContext,
  admin: AdminDeskRequester,
): Promise<{ delegation: Delegation; config: ResolvedPluginConfig }> {
  if (context.agentId?.toLowerCase() !== FI_ADMIN_DELEGATION_AGENT_ID) {
    throw new Error("Admin read delegation requires the admin agent");
  }
  const proven = admin();
  if (!proven) {
    throw new Error("This turn has no current verified Fi-admin requester");
  }
  const delegation = await lookupDelegation(proven.connection, proven.body, {
    agentId: FI_ADMIN_DELEGATION_AGENT_ID,
    turn: proven.turn,
    expectedSlackRequesterEmail: proven.expectedSlackRequesterEmail,
    signal: AbortSignal.timeout(15000),
  });
  if (!delegation) {
    throw new Error("The current requester is not linked to an active Fi member");
  }
  return { delegation, config: proven.connection };
}
