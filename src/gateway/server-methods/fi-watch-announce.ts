import { createHash } from "node:crypto";
import { resolveAgentWatchDelivery } from "../../../extensions/cellect/api.js";
import {
  ErrorCodes,
  errorShape,
  validateFiWatchAnnounceParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  agentWatchAttestationJobId,
  isAgentWatchHookSessionKey,
} from "../../infra/hook-requester-attestation.js";
import { publishPersonalReviewReport } from "./fi-review-publication.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

const MATRIX_ROOM = /^![^\s:]+:\S+$/;

/**
 * An agent watch wake's update, posted by the owner's agent into the room Fi
 * names. Fi verifies the `fwa:` receipt and names the owner and agent; the
 * room must still admit that owner when the bot posts.
 */
export const fiWatchAnnounceHandlers: GatewayRequestHandlers = {
  "fi.watch.announce": defineValidatedGatewayMethod(
    "fi.watch.announce",
    validateFiWatchAnnounceParams,
    async ({ params, respond, signal }) => {
      const jobId = agentWatchAttestationJobId(params.watchAttestation);
      if (
        !jobId ||
        !isAgentWatchHookSessionKey(params.childSessionKey) ||
        !MATRIX_ROOM.test(params.roomId)
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "watch_delivery_forbidden"),
        );
        return;
      }
      try {
        // Fi's authority is checked once, as the post starts; the room audience is checked at each send.
        const owner = await resolveAgentWatchDelivery(getRuntimeConfig(), params, signal);
        // One post per Fi key and text within this wake job (a job retry with a new
        // check posts its own update); its own replay namespace beside reviews.
        const digest = createHash("sha256")
          .update(`${jobId}\0${params.idempotencyKey}\0${params.resultText}`)
          .digest("hex");
        const result = await publishPersonalReviewReport({
          getConfig: getRuntimeConfig,
          owner: { ...owner, roomId: params.roomId, jobId },
          resultText: params.resultText,
          idempotencyKey: `watch:${digest}`,
          retentionIdPrefix: "watch:",
          signal,
          assertOwnerCurrent: async () => {},
        });
        respond(true, result);
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "watch_delivery_unavailable"));
      }
    },
  ),
};
