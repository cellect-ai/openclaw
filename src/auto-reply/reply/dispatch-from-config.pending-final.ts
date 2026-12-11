import { applySessionEntryOperation } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import { settlePendingFinalDelivery } from "../../infra/outbound/delivery-completion.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  getReplyPayloadMetadata,
  type ReplyPayload,
  type ReplyPayloadMetadata,
} from "../reply-payload.js";

type PendingFinalDeliveryIdentity = NonNullable<
  ReplyPayloadMetadata["pendingFinalDeliveryCompletion"]
>;

type PendingFinalDeliveryClearIdentity = Omit<PendingFinalDeliveryIdentity, "deliveryId">;

type PendingFinalDeliveryOptions = { preserveActivity?: boolean };

const terminalReceipts = resolveGlobalSingleton(
  Symbol.for("openclaw.pendingFinalDeliveryReceipts"),
  () =>
    new WeakMap<
      PendingFinalDeliveryIdentity,
      { state: "delivered" | "suppressed"; cleared: boolean }
    >(),
);

/** Channel settlement and dispatcher cleanup share the same committed receipt. */
export async function settleReplyPendingFinalDelivery(
  payload: ReplyPayload,
  state: Parameters<typeof settlePendingFinalDelivery>[1],
  expectedStates?: Parameters<typeof settlePendingFinalDelivery>[2],
): Promise<Awaited<ReturnType<typeof settlePendingFinalDelivery>> | undefined> {
  const metadata = getReplyPayloadMetadata(payload);
  const completion = metadata?.pendingFinalDeliveryCompletion;
  if (!completion) {
    return undefined;
  }
  const cleanup = metadata.pendingFinalDeliveryCleanup;
  const terminal = state === "delivered" || state === "suppressed";
  const receipt = terminalReceipts.get(completion);
  if (receipt && (!terminal || !cleanup || receipt.cleared)) {
    return { state: receipt.state };
  }
  const result = await settlePendingFinalDelivery(
    { kind: "pending-final", ...completion },
    state,
    expectedStates,
    terminal && cleanup
      ? {
          preserveActivity: cleanup.preserveActivity,
          clearAfterSettled: true,
        }
      : undefined,
  );
  if (result.state === "delivered" || result.state === "suppressed") {
    terminalReceipts.set(completion, {
      state: result.state,
      cleared: terminal && Boolean(cleanup),
    });
  }
  return result;
}

export async function suppressPendingFinalDelivery(
  payload: ReplyPayload | undefined,
  options: PendingFinalDeliveryOptions = {},
): Promise<void> {
  const completion = payload
    ? getReplyPayloadMetadata(payload)?.pendingFinalDeliveryCompletion
    : undefined;
  if (completion) {
    await settlePendingFinalDelivery(
      { kind: "pending-final", ...completion },
      "suppressed",
      ["prepared"],
      { ...options, clearAfterSettled: true },
    );
  }
}

export async function clearPendingFinalDeliveryAfterSuccess(
  identity?: PendingFinalDeliveryClearIdentity,
  options: PendingFinalDeliveryOptions = {},
): Promise<void> {
  if (!identity) {
    return;
  }
  await applySessionEntryOperation(
    { agentId: identity.agentId, storePath: identity.storePath, sessionKey: identity.sessionKey },
    {
      kind: "pending-final-clear",
      sessionId: identity.sessionId,
      intentId: identity.intentId,
      now: Date.now(),
    },
    {
      result: "none",
      skipMaintenance: true,
      takeCacheOwnership: true,
      preserveActivity: options.preserveActivity,
      workerGuard: {},
    },
  );
}

/**
 * Promote an already-closed, fully-settled prior pendingFinalDelivery into
 * completedFinalDeliveries (preserving projectionConsumers custody) before
 * persisting a new turn's pendingFinalDelivery. Open or unsettled rows are
 * left untouched so custody checks still fail closed.
 */
export async function promoteSettledClosedPendingFinalDelivery(params: {
  agentId?: string;
  storePath: string;
  sessionKey: string;
  sessionEntry?: Pick<SessionEntry, "sessionId" | "pendingFinalDelivery">;
}): Promise<boolean> {
  const entry = params.sessionEntry;
  const pending = entry?.pendingFinalDelivery;
  if (
    !entry?.sessionId ||
    !pending?.intentId ||
    pending.dispatchState !== "closed" ||
    !pending.deliveries?.length ||
    !pending.deliveries.every(({ state }) => state === "delivered" || state === "suppressed")
  ) {
    return false;
  }
  await clearPendingFinalDeliveryAfterSuccess(
    {
      agentId: params.agentId,
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
      intentId: pending.intentId,
    },
    { preserveActivity: true },
  );
  return true;
}
