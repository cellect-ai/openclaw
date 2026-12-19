import type { Delegation } from "./fi-delegation.js";

/** Compatibility check on a token returned by the trusted Fi server, not a
 * signature verifier. Fi still authenticates the signature on every use. A
 * server rollback must not turn a source-bound wake into an ordinary token. */
export function assertMailWakeResponseClaims(
  delegation: Partial<Pick<Delegation, "fi" | "user">>,
  environment: "dev" | "staging" | "prod" | undefined,
  agentId: "cellect-fi-user" | "cellect-fi-admin",
): void {
  const refuse = () => {
    throw new Error("Fi returned no compatible source-bound mail credential");
  };
  const token = delegation.fi?.token;
  if (typeof token !== "string" || token.length > 16384) {
    return refuse();
  }
  const parts = token.split(".");
  const [encodedHeader, encodedClaims] = parts;
  if (
    parts.length !== 3 ||
    !encodedHeader ||
    !encodedClaims ||
    parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))
  ) {
    return refuse();
  }
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(encodedClaims, "base64url").toString("utf8"));
  } catch {
    return refuse();
  }
  const now = Math.floor(Date.now() / 1000);
  const ttl = agentId === "cellect-fi-admin" ? 600 : 300;
  if (
    !header ||
    Array.isArray(header) ||
    !claims ||
    Array.isArray(claims) ||
    header.alg !== "HS256" ||
    claims.iss !== "fi-openclaw-user-delegation" ||
    claims.aud !== "fi-openclaw-user-api" ||
    claims.wake_session !== true ||
    typeof claims.wake_message_id !== "string" ||
    !/^[^\s]{1,512}$/.test(claims.wake_message_id) ||
    claims.agent_id !== agentId ||
    claims.org_slug !== delegation.user?.orgSlug ||
    typeof claims.sub !== "string" ||
    claims.sub.toLowerCase() !== delegation.user?.email?.trim().toLowerCase() ||
    !environment ||
    claims.env !== environment ||
    typeof claims.cred !== "string" ||
    !claims.cred.trim() ||
    !Number.isSafeInteger(claims.exp) ||
    !Number.isSafeInteger(claims.iat) ||
    typeof claims.exp !== "number" ||
    typeof claims.iat !== "number" ||
    claims.exp <= now ||
    claims.exp > now + ttl + 30 ||
    claims.iat > now + 30 ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > ttl ||
    typeof delegation.fi?.expiresAt !== "number" ||
    Math.abs(delegation.fi.expiresAt - claims.exp) > 1
  ) {
    return refuse();
  }
}
