/**
 * Agent watch wakes: Fi wakes the owner's tier for one work-item watch on a
 * `hook:fi-watch:` session with an opaque `fwa:` receipt (host:
 * src/infra/hook-requester-attestation.ts). Its own purpose: never a review,
 * shadow or guest receipt, and never a live requester turn.
 */
const WATCH = /^(?:agent:(cellect-fi-user|cellect-fi-admin):)?hook:fi-watch:[a-f0-9]{40}$/i;
const ATTESTATION = /^fwa:[A-Za-z0-9_-]{1,100}:[A-Za-z0-9_-]{43}$/;
export function watchRunClaimed(context: { sessionKey?: string }): boolean {
  return /(?:^|:)hook:fi-watch:/i.test(context.sessionKey ?? "");
}
/** The watch's agent: the user agent or the admin agent. A run key naming another agent is refused. */
export function watchRunAgent(context: {
  agentId?: string;
  sessionKey?: string;
}): "cellect-fi-user" | "cellect-fi-admin" | undefined {
  const keyed = WATCH.exec(context.sessionKey ?? "");
  if (
    !keyed ||
    (context.agentId !== "cellect-fi-user" && context.agentId !== "cellect-fi-admin") ||
    (keyed[1] && keyed[1].toLowerCase() !== context.agentId)
  ) {
    return undefined;
  }
  return context.agentId;
}
export function watchToolAttestation(context: {
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  hookRequesterAttestation?: string;
}): string | undefined {
  const token = context.hookRequesterAttestation;
  return watchRunAgent(context) !== undefined &&
    Boolean(context.runId) &&
    typeof token === "string" &&
    token.length <= 256 &&
    ATTESTATION.test(token)
    ? token
    : undefined;
}
