// Rows whose publication facts cannot be reconciled stay queued and untouched.
// Retrying them cannot succeed and kept the recovery root busy, so that a
// gateway could never drain. A restart inspects them once more.
import type {
  OutboundDeliveryResult,
  OutboundPayloadDeliveryOutcome,
  OutboundDeliveryError,
} from "./deliver-types.js";
import { assertDeliveryPublicationOwner } from "./delivery-queue-publication-owner.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";

const parked = new Set<string>();
const parkedKey = (stateDir: string | undefined, id: string) => `${stateDir ?? ""}\0${id}`;

export function isDeliveryParked(stateDir: string | undefined, id: string): boolean {
  return parked.has(parkedKey(stateDir, id));
}

export function parkUnackableDelivery(stateDir: string | undefined, id: string, error: string) {
  if (error.includes("does not match its durable owner")) {
    parked.add(parkedKey(stateDir, id));
  }
}

/** Unproven publication custody is reported once, then left alone. */
export function inspectDeliveryCustody(
  entry: QueuedDelivery,
  stateDir: string | undefined,
  log: { warn(message: string): void },
): "proven" | "rejected" | "parked" {
  if (isDeliveryParked(stateDir, entry.id)) {
    return "parked";
  }
  try {
    assertDeliveryPublicationOwner(entry);
    return "proven";
  } catch (error) {
    parked.add(parkedKey(stateDir, entry.id));
    log.warn(String(error));
    return "rejected";
  }
}

export type LiveFinalDeliveryResult =
  | { status: "not-attempted" }
  | {
      status: "recovered";
      results: OutboundDeliveryResult[];
      payloadOutcomes: OutboundPayloadDeliveryOutcome[];
    }
  | {
      status: "failed";
      error: OutboundDeliveryError;
      results: OutboundDeliveryResult[];
      payloadOutcomes: OutboundPayloadDeliveryOutcome[];
    };
