import type {
  DeliveryPublicationEvidence,
  PayloadPublicationEvidence,
  PayloadPublicationSuppression,
} from "./delivery-queue-publication.types.js";
export type AckDeliveryOptions = {
  confirmedDelivery?: { canonicalTo?: string; directDelivery?: true };
  retainSpoolArtifacts?: boolean;
  suppressCompletionReceipt?: boolean;
  /**
   * Skip publication staging for a batch whose every payload was natively suppressed.
   * Defaults to suppressCompletionReceipt; receipt retention stays a separate policy.
   */
  suppressPublication?: boolean;
  publicationEvidence?: DeliveryPublicationEvidence;
  publicationEvidenceByPayload?: readonly PayloadPublicationEvidence[];
  publicationSuppressionsByPayload?: readonly PayloadPublicationSuppression[];
  completionReceipt?: Readonly<{ platformMessageId: string }>;
  expectedPlatformSendAttemptId?: string | null;
};

export type FailPendingDeliveryResult = { status: "failed" } | { status: "not_pending" };
