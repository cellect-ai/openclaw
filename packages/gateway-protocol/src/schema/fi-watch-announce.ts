import type { Static } from "typebox";
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";

/**
 * Fi's update for one agent watch wake. The owner and agent come only from Fi's
 * check of the `fwa:` receipt; the room must admit that owner. `conversationId`
 * and `label` are Fi's record of the origin, not delivery inputs.
 */
export const FiWatchAnnounceParamsSchema = closedObject({
  watchAttestation: Type.String({ minLength: 1, maxLength: 256 }),
  childSessionKey: Type.String({ minLength: 1, maxLength: 250 }),
  conversationId: Type.String({ minLength: 1, maxLength: 200 }),
  roomId: Type.String({ minLength: 1, maxLength: 256 }),
  idempotencyKey: Type.String({ minLength: 1, maxLength: 200 }),
  label: Type.String({ minLength: 1, maxLength: 80 }),
  resultText: Type.String({ minLength: 1, maxLength: 24_000 }),
});
export type FiWatchAnnounceParams = Static<typeof FiWatchAnnounceParamsSchema>;
