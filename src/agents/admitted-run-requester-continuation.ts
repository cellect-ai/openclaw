import {
  getAgentRunContext,
  type AgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import type { PluginHookRequesterContinuation } from "../plugins/hook-agent-context.types.js";
import { bindRequesterOwnerIdentity } from "./cron-creator-authority-context.js";

type ActiveAgentRunContext = NonNullable<ReturnType<typeof getAgentRunContext>>;

const preAdmissionRequesterContinuations = new WeakMap<
  ActiveAgentRunContext,
  PluginHookRequesterContinuation
>();

export function readPreAdmissionRequesterContinuation(params: {
  current: ActiveAgentRunContext;
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
}): PluginHookRequesterContinuation | undefined {
  const preAdmitted = preAdmissionRequesterContinuations.get(params.current);
  if (
    !preAdmitted ||
    preAdmitted.runId !== params.runId ||
    preAdmitted.sessionKey !== params.sessionKey ||
    preAdmitted.sessionId !== params.sessionId ||
    preAdmitted.agentId !== params.current.agentId
  ) {
    return undefined;
  }
  preAdmitted.assertCurrent();
  return preAdmitted;
}

export function resolvePostAdmissionRequesterContinuation(params: {
  current: ActiveAgentRunContext;
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  bind: (source: PluginHookRequesterContinuation) => void;
}): PluginHookRequesterContinuation | undefined {
  const preAdmitted = readPreAdmissionRequesterContinuation(params);
  if (preAdmitted) {
    return preAdmitted;
  }
  const owner = bindRequesterOwnerIdentity({ ...params, agentId: params.current.agentId });
  if (
    !owner?.sourceTurnId ||
    !owner.channel ||
    !owner.senderId ||
    !params.current.agentId ||
    !params.runId ||
    !params.sessionKey ||
    !params.sessionId
  ) {
    return undefined;
  }
  params.bind({
    runId: params.runId,
    agentId: params.current.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    sourceTurnId: owner.sourceTurnId,
    channel: owner.channel,
    senderId: owner.senderId,
    accountId: owner.accountId,
    chatId: owner.chatId,
    eventId: owner.eventId,
    assertCurrent: owner.assertCurrent,
  });
  return undefined;
}

/**
 * Resolves live requester continuation during pre-reply hooks (before `prepared.admit()`
 * binds `delegatedAuthority`), latching onto the admitted authority once bound so
 * revocation on outer close immediately invalidates the same frozen reference.
 */
export function resolvePreAdmissionRequesterContinuation(params: {
  current: ActiveAgentRunContext;
  runId: string;
  sessionKey: string;
  sessionId: string;
  isAuthorityActive: (authority: AgentRunDelegatedAuthority) => boolean;
}): PluginHookRequesterContinuation | undefined {
  const existing = readPreAdmissionRequesterContinuation(params);
  if (existing) {
    return existing;
  }
  const { current, runId, sessionKey, sessionId, isAuthorityActive } = params;
  const owner = bindRequesterOwnerIdentity({
    runId,
    sessionKey,
    sessionId,
    agentId: current.agentId,
    allowPreAdmission: true,
  });
  if (!owner?.sourceTurnId || !owner.channel || !owner.senderId || !current.agentId) {
    return undefined;
  }
  const agentId = current.agentId;
  let latchedAuthority: AgentRunDelegatedAuthority | undefined;
  const assertCurrent = () => {
    owner.assertCurrent();
    const live = getAgentRunContext(runId);
    if (
      live !== current ||
      live.agentId !== agentId ||
      live.sessionKey !== sessionKey ||
      live.sessionId !== sessionId
    ) {
      throw new Error("Requester continuation is no longer active");
    }
    if (live.delegatedAuthority && !latchedAuthority) {
      latchedAuthority = live.delegatedAuthority;
    }
    if (
      latchedAuthority &&
      (live.delegatedAuthority !== latchedAuthority || !isAuthorityActive(latchedAuthority))
    ) {
      throw new Error("Requester continuation is no longer active");
    }
  };
  assertCurrent();
  const frozen: PluginHookRequesterContinuation = Object.freeze({
    runId,
    agentId,
    sessionKey,
    sessionId,
    sourceTurnId: owner.sourceTurnId,
    channel: owner.channel,
    senderId: owner.senderId,
    accountId: owner.accountId,
    chatId: owner.chatId,
    eventId: owner.eventId,
    assertCurrent,
  });
  preAdmissionRequesterContinuations.set(current, frozen);
  return frozen;
}
