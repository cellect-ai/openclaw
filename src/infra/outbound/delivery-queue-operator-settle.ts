// Operator-driven, send-free settlement of outbound delivery-queue rows.
// Runs offline only. It reuses the queue's own failure settlement and native ACK
// custody; it never resolves a channel adapter or performs a provider send.
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { getErrnoCode } from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import { createQueuedDeliveryOwner } from "./deliver-queue-state.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import { settleDurableDelivery } from "./delivery-completion.js";
import { captureDeliveryPublicationEvidence } from "./delivery-queue-publication-evidence.js";
import {
  assertDeliveryPublicationOwner,
  requiresDeliveryPublicationOwner,
} from "./delivery-queue-publication-owner.js";
import { DeliveryPublicationPendingError } from "./delivery-queue-publication.js";
import { settleQueuedFailure } from "./delivery-queue-recovery-failure.js";
import { recoveryPlatformAttemptId } from "./delivery-queue-recovery-policy.js";
import { loadUnfinishedDelivery, type QueuedDelivery } from "./delivery-queue-storage.js";
import { commitRecoveredVisibleMessages } from "./delivery-queue-transcript.js";

export const OPERATOR_SETTLED_UNSENT_PREFIX = "operator_settled_unsent";

export type OperatorSettleRequest = {
  id: string;
  outcome: "unsent" | "delivered";
  /** Provider message/event id; required for (and only valid with) `delivered`. */
  eventId?: string;
  reason: string;
  operator: string;
};

export type OperatorSettleStatus =
  | "planned"
  | "settled"
  | "settled-projection-pending"
  | "partial"
  | "not-found"
  | "refused";

export type OperatorSettleResult = {
  id: string;
  outcome: OperatorSettleRequest["outcome"];
  status: OperatorSettleStatus;
  /** Why a row was refused or left partial. Never message content. */
  detail?: string;
  /** Metadata only: no payload text, media or recipient. */
  state?: {
    channel: string;
    recoveryState: string;
    attemptCount: number;
    platformSendStarted: boolean;
    completion: string;
    publicationOwner: "present" | "absent" | "not-required";
    /** A failure settlement was already staged (for example by a Gateway that stopped mid-settle). */
    stagedSettlement: boolean;
  };
  plan?: string;
};

export type OperatorSettleLogger = { info(msg: string): void; warn(msg: string): void };

function describeState(entry: QueuedDelivery): NonNullable<OperatorSettleResult["state"]> {
  return {
    channel: entry.channel,
    recoveryState: entry.settlement ? "settlement_pending" : (entry.recoveryState ?? "pending"),
    attemptCount: entry.attemptCount,
    platformSendStarted: entry.platformSendStartedAt !== undefined,
    completion: entry.deliveryCompletion?.kind ?? "none",
    stagedSettlement: entry.settlement !== undefined,
    publicationOwner: requiresDeliveryPublicationOwner(entry)
      ? entry.publicationOwner
        ? "present"
        : "absent"
      : "not-required",
  };
}

function validate(request: OperatorSettleRequest): string | undefined {
  if (!request.id.trim()) return "delivery id is required";
  if (!request.reason.trim()) return "a reason is required";
  if (request.outcome === "delivered" && !request.eventId?.trim()) {
    return "outcome delivered requires the provider event id";
  }
  if (request.outcome === "unsent" && request.eventId !== undefined) {
    return "an event id is only valid with outcome delivered";
  }
  return undefined;
}

/** Shape check only: the id is otherwise trusted exactly as the operator typed it. */
function eventIdShapeError(channel: string, eventId: string): string | undefined {
  if (/\s/.test(eventId)) return "event id must not contain whitespace";
  if (channel === "matrix" && !/^\$[A-Za-z0-9_+/=-]+$/.test(eventId)) {
    return "matrix event id must look like $<opaque id>";
  }
  if (channel === "slack" && !/^\d+\.\d+$/.test(eventId)) {
    return "slack event id must be a message ts like 1700000000.000100";
  }
  return undefined;
}

const ACK_FAILED_NOTICE =
  "do not start the Gateway until the row has been inspected; the message may already be recorded as delivered";

/** moveToFailed throws a plain Error (no errno code) when the pending row is gone. */
function isVanishedPendingRowError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.startsWith("No pending outbound delivery queue entry")
  );
}

/**
 * Settle one row. `dryRun` reads and plans only. Refusals leave the row untouched:
 * a delivered claim needs the row's frozen publication owner whenever the row
 * carries a final publication, and is refused otherwise rather than bypassed.
 */
export async function settleQueuedDeliveryByOperator(
  request: OperatorSettleRequest,
  params: {
    cfg: OpenClawConfig;
    log: OperatorSettleLogger;
    stateDir?: string;
    dryRun?: boolean;
  },
): Promise<OperatorSettleResult> {
  const base = { id: request.id, outcome: request.outcome } as const;
  const invalid = validate(request);
  if (invalid) return { ...base, status: "refused", detail: invalid };
  const stateContext = captureDeliveryQueueStateContext(params.stateDir);
  const stateDir = stateContext.stateDir;
  const entry = await loadUnfinishedDelivery(request.id, stateDir, stateContext);
  if (!entry) {
    return {
      ...base,
      status: "not-found",
      detail: "no unfinished delivery with this id (already settled, failed or removed)",
    };
  }
  const state = describeState(entry);
  const refuse = (detail: string): OperatorSettleResult => ({
    ...base,
    status: "refused",
    state,
    detail,
  });

  const staged = entry.settlement;
  if (request.outcome === "unsent" && staged?.unknownSendCleanup) {
    return refuse("staged settlement present; finish through the Gateway");
  }
  if (request.outcome === "delivered" && staged) {
    return refuse(
      staged.unknownSendCleanup
        ? "row already has a staged failure settlement that needs adapter cleanup; finish through the Gateway"
        : "row already has a staged failure settlement; settle it as unsent or finish through the Gateway",
    );
  }

  let evidence: ReturnType<typeof captureDeliveryPublicationEvidence>;
  let result: OutboundDeliveryResult | undefined;
  if (request.outcome === "delivered") {
    if (entry.preparedBatch.sourcePayloadCount !== 1) {
      return refuse(
        `delivered settle needs a single-payload row (this row has ${entry.preparedBatch.sourcePayloadCount} source payloads); settle it as unsent`,
      );
    }
    const shapeError = eventIdShapeError(entry.channel, request.eventId!.trim());
    if (shapeError) return refuse(shapeError);
    if (requiresDeliveryPublicationOwner(entry)) {
      try {
        assertDeliveryPublicationOwner(entry);
      } catch (error) {
        return refuse(formatErrorMessage(error));
      }
    }
    result = { channel: entry.channel, messageId: request.eventId!.trim() };
    try {
      evidence = captureDeliveryPublicationEvidence([result], entry);
    } catch (error) {
      return refuse(formatErrorMessage(error));
    }
    // The frozen admission route is the custody fact; the same entry produced this evidence.
    if (evidence && entry.publicationOwner) {
      const frozenTarget = entry.publicationOwner.normalizedTarget;
      evidence = {
        ...evidence,
        normalizedTarget: frozenTarget,
        placement: {
          ...evidence.placement,
          targets: evidence.placement.targets.map(() => frozenTarget),
        },
      };
    }
  }

  const plan =
    request.outcome === "unsent"
      ? staged
        ? "finish the already staged settlement (its earlier error is kept; --reason is not recorded in the row); no send"
        : `move to failed (${OPERATOR_SETTLED_UNSENT_PREFIX}); no send${entry.deliveryCompletion ? "; settle completion owner" : ""}`
      : `ack as delivered (event ${request.eventId}); no send${entry.deliveryCompletion ? "; settle completion owner" : ""}`;
  if (params.dryRun) return { ...base, status: "planned", state, plan };

  let outcome: OperatorSettleResult;
  try {
    outcome =
      request.outcome === "unsent"
        ? await settleUnsent(entry, request, params, stateContext)
        : await settleDelivered(entry, evidence, result!, params, stateContext);
  } catch (error) {
    outcome = { ...base, status: "partial", detail: formatErrorMessage(error) };
  }
  const eventIdField =
    request.outcome === "delivered" ? ` eventId=${JSON.stringify(request.eventId!.trim())}` : "";
  const logLine = `delivery settle id=${JSON.stringify(request.id)} outcome=${request.outcome}${eventIdField} status=${outcome.status} operator=${JSON.stringify(request.operator)} reason=${JSON.stringify(request.reason)}`;
  if (outcome.status === "settled" || outcome.status === "settled-projection-pending") {
    params.log.info(logLine);
  } else {
    params.log.warn(logLine);
  }
  return { ...outcome, state };
}

async function settleUnsent(
  entry: QueuedDelivery,
  request: OperatorSettleRequest,
  params: { cfg: OpenClawConfig; log: OperatorSettleLogger; stateDir?: string },
  stateContext: ReturnType<typeof captureDeliveryQueueStateContext>,
): Promise<OperatorSettleResult> {
  const base = { id: request.id, outcome: request.outcome } as const;
  const error = `${OPERATOR_SETTLED_UNSENT_PREFIX}: ${request.reason}`;
  // Only a row with no send evidence is proven unsent and gets a no-send rejection.
  // A row whose send may have started is still settled terminally, but the completion
  // owner is told the outcome is unknown (platformSendStarted), never "proven no-send".
  // skipUnknownSendCleanup keeps the unknown-send path, whose cleanup would resolve a
  // channel adapter, out of this command.
  const neverStarted =
    entry.platformSendStartedAt === undefined &&
    entry.recoveryState !== "send_attempt_started" &&
    entry.recoveryState !== "unknown_after_send";
  const settled = await settleQueuedFailure(
    {
      entry,
      cfg: params.cfg,
      log: { ...params.log, error: params.log.warn },
      stateDir: stateContext.stateDir,
      error,
      ...(neverStarted ? { rejectionError: error } : { outcome: "unknown" as const }),
      skipUnknownSendCleanup: true,
    },
    stateContext,
  );
  if (settled === "moved-to-failed") {
    return {
      ...base,
      status: "settled",
      ...(entry.settlement
        ? { detail: "reused the already staged settlement; its earlier error was kept" }
        : {}),
    };
  }
  if (settled === "already-gone") {
    return { ...base, status: "not-found", detail: "row changed or disappeared during settle" };
  }
  return {
    ...base,
    status: "partial",
    detail: "settlement staged but not finalized; rerun the same command",
  };
}

async function settleDelivered(
  entry: QueuedDelivery,
  evidence: ReturnType<typeof captureDeliveryPublicationEvidence>,
  result: OutboundDeliveryResult,
  params: { cfg: OpenClawConfig; log: OperatorSettleLogger; stateDir?: string },
  stateContext: ReturnType<typeof captureDeliveryQueueStateContext>,
): Promise<OperatorSettleResult> {
  const base = { id: entry.id, outcome: "delivered" } as const;
  const owner = createQueuedDeliveryOwner(
    {
      queueId: entry.id,
      stateDir: stateContext.stateDir,
      expectedPlatformSendAttemptId: recoveryPlatformAttemptId(entry),
    },
    stateContext,
  );
  let projectionPending = false;
  try {
    if (entry.deliveryCompletion) {
      await settleDurableDelivery(
        entry.deliveryCompletion,
        {
          result,
          finalPhysicalReceipt: evidence,
          batch: {
            results: [result],
            payloadCount: entry.preparedBatch.sourcePayloadCount,
            payloadOutcomes: [{ index: 0, status: "sent", results: [result] }],
          },
        },
        stateContext.stateDir,
        stateContext,
      );
    }
    try {
      await owner.ack(
        evidence
          ? {
              publicationEvidence: evidence,
              completionReceipt: { platformMessageId: evidence.platformMessageId },
            }
          : undefined,
      );
    } catch (error) {
      if (!(error instanceof DeliveryPublicationPendingError)) throw error;
      // Custody and ACK committed together; the projection is replayed by the next gateway start.
      projectionPending = true;
    }
  } catch (error) {
    // The completion owner may already have seen "sent", so the row must not stay pending where
    // a later Gateway start could send it again: retire it to failed (terminal, never retried).
    const message = `failed to ack operator-settled delivery: ${formatErrorMessage(error)}`;
    if (getErrnoCode(error) === "ENOENT") {
      return { ...base, status: "not-found", detail: `${message}; row is already gone` };
    }
    try {
      await owner.retire();
    } catch (retireError) {
      if (isVanishedPendingRowError(retireError) || getErrnoCode(retireError) === "ENOENT") {
        return { ...base, status: "not-found", detail: `${message}; row is already gone` };
      }
      return {
        ...base,
        status: "partial",
        detail: `${message}; could not retire the row (${formatErrorMessage(retireError)}); ${ACK_FAILED_NOTICE}`,
      };
    }
    return {
      ...base,
      status: "partial",
      detail: `${message}; row moved to failed and will not be retried; inspect it before relying on the delivery record`,
    };
  }
  await commitRecoveredVisibleMessages({ cfg: params.cfg, entry, log: params.log }, stateContext);
  return { ...base, status: projectionPending ? "settled-projection-pending" : "settled" };
}
