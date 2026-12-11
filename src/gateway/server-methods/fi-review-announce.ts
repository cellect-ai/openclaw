import { createHash } from "node:crypto";
import { resolvePersonalReviewDelivery } from "../../../extensions/cellect/api.js";
import {
  ErrorCodes,
  errorShape,
  validateFiReviewAnnounceParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { getRuntimeConfig } from "../../config/config.js";
import { isPersonalReviewHookSessionKey } from "../../infra/hook-requester-attestation.js";
import { publishPersonalReviewReport } from "./fi-review-publication.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export const fiReviewAnnounceHandlers: GatewayRequestHandlers = {
  "fi.review.announce": defineValidatedGatewayMethod(
    "fi.review.announce",
    validateFiReviewAnnounceParams,
    async ({ params, respond, signal }) => {
      // Older gateways reject this extra field before any publication is attempted.
      if (params.capabilityProbe === true) {
        respond(true, { maxResultText: 24_000, nativePresentation: true });
        return;
      }
      if (
        !isPersonalReviewHookSessionKey(params.childSessionKey) ||
        !/^pra:[A-Za-z0-9_-]{1,100}:[A-Za-z0-9_-]{43}$/.test(params.reviewAttestation)
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "review_delivery_forbidden"),
        );
        return;
      }
      try {
        const current = () => resolvePersonalReviewDelivery(getRuntimeConfig(), params, signal);
        const owner = await current();
        const beforeDelivery = async () => {
          const latest = await current();
          if (
            latest.ownerEmail !== owner.ownerEmail ||
            latest.roomId !== owner.roomId ||
            latest.jobId !== owner.jobId ||
            latest.agentId !== owner.agentId ||
            JSON.stringify(latest.presentation) !== JSON.stringify(owner.presentation)
          ) {
            throw new Error("review_destination_changed");
          }
        };
        // The native delivery owner supplies restart-safe direct idempotency; separate replay namespace from mail.
        const key = `review:${createHash("sha256").update(owner.jobId).digest("hex")}`;
        const result = await publishPersonalReviewReport({
          getConfig: getRuntimeConfig,
          owner,
          resultText: owner.presentation?.body ?? params.resultText,
          idempotencyKey: key,
          retentionIdPrefix: "review:",
          signal,
          assertOwnerCurrent: beforeDelivery,
          ...(owner.presentation ? { presentation: owner.presentation.openUI } : {}),
        });
        respond(true, result);
      } catch {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "review_delivery_unavailable"),
        );
      }
    },
  ),
};
