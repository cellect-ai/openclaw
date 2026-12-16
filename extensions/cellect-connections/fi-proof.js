import { matrixTurn } from "./matrix-turn.js";

const MAIN = "cellect-main";
const orgPins = new WeakMap();
const CONTEXT_KEYS = [
  "agentId",
  "agentAccountId",
  "nativeChannelId",
  "requesterSenderId",
  "currentMessageId",
  "runId",
  "sessionKey",
];

function authority(fi, context) {
  if (!fi || typeof fi !== "object") return null;
  if (Object.hasOwn(fi, "operatorAgentId")) {
    if (
      fi.operatorAgentId !== MAIN ||
      context.agentId !== MAIN ||
      Object.hasOwn(fi, "tenantOrgId") ||
      Object.hasOwn(fi, "matrixTenantOrgId")
    )
      return null;
    return { operator: true, agentId: MAIN, orgId: null };
  }
  const orgId = fi.tenantOrgId ?? fi.matrixTenantOrgId;
  if (
    typeof orgId !== "string" ||
    !orgId.trim() ||
    (fi.tenantOrgId !== undefined &&
      fi.matrixTenantOrgId !== undefined &&
      fi.tenantOrgId !== fi.matrixTenantOrgId)
  )
    return null;
  return { operator: false, agentId: context.agentId, orgId };
}

/** Validate the existing Fi proof; identity, provider and mailbox grants stay with callers. */
export function beginFiProof(readFi, context) {
  const initial = authority(readFi(), context);
  const captured = CONTEXT_KEYS.map((key) => context[key]);
  const turn = matrixTurn(context);
  const pinKey = turn ?? context;
  return {
    available: initial !== null,
    operator: initial?.operator === true,
    accepts(result) {
      context.assertInvocationCurrent?.();
      turn?.assertCurrent();
      const current = authority(readFi(), context);
      if (
        !initial ||
        !current ||
        current.operator !== initial.operator ||
        current.orgId !== initial.orgId ||
        current.agentId !== initial.agentId ||
        CONTEXT_KEYS.some((key, index) => context[key] !== captured[index]) ||
        result?.ok !== true ||
        result.agentId !== initial.agentId
      )
        return false;
      if (!initial.operator)
        return result.orgId === initial.orgId && result.credentialClass !== "operator";
      if (
        result.credentialClass !== "operator" ||
        typeof result.orgId !== "string" ||
        !result.orgId.trim()
      )
        return false;
      // The captured native capability also checks its admitted turn/session.
      // Legacy event proofs pin the first authenticated org for this invocation;
      // secondary provider-policy checks cannot silently switch tenant context.
      const prior = orgPins.get(pinKey);
      if (prior && prior !== result.orgId) return false;
      orgPins.set(pinKey, result.orgId);
      return true;
    },
  };
}
