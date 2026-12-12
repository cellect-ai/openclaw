import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";
import {
  CRON_MANAGEMENT_METHODS,
  createCronCreatorAuthorityRunScope,
  hasCronAuthenticatedRequester,
  isCronModelManagementAllowed,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../gateway/cron-creator-authority-grant.js";
import type {
  CronAuthenticatedChannelRequester,
  CronCreatorAuthorityCapability,
  CronCreatorAuthorityRunScope,
  CronManagementEntitlement,
} from "../gateway/cron-creator-authority-grant.types.js";
import {
  getAgentRunContext,
  validateAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { AsyncContext } from "../shared/async-context.js";
import { requesterCreatorProfileId } from "./requester-origin.js";
import type {
  CronCreatorToolAuthorityMaterialization,
  CronToolOptions,
} from "./tools/cron-tool.types.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type CronCreatorAuthorityResolver = NonNullable<CronToolOptions["resolveCreatorToolAuthority"]>;
type CronCreatorAuthorityMaterializer = (options?: {
  signal?: AbortSignal;
}) => Promise<CronCreatorToolAuthorityMaterialization>;

type CronCreatorAuthorityResolverScope = {
  resolve: CronCreatorAuthorityMaterializer;
  runId: string;
};

export function createCronCreatorAuthorityCapability(
  runId: string,
  callerOrigin?: CronScheduledToolCallerOrigin,
  managementEntitlement?: CronManagementEntitlement,
  isCurrent?: () => boolean,
  channelRequester?: CronAuthenticatedChannelRequester,
  callerScopedCreation?: true,
  personal?: Pick<CronCreatorAuthorityRunScope, "personalProfileId" | "personalEditsOnly">,
  requesterOwner?: CronCreatorAuthorityCapability["requesterOwner"],
): CronCreatorAuthorityCapability | undefined;
export function createCronCreatorAuthorityCapability(
  runId: string,
  callerOrigin: CronScheduledToolCallerOrigin | undefined,
  managementEntitlement: CronManagementEntitlement | undefined,
  isCurrent: (() => boolean) | undefined,
  channelRequester: CronAuthenticatedChannelRequester | undefined,
  requesterOwner: CronCreatorAuthorityCapability["requesterOwner"],
  callerScopedCreation?: true,
  personal?: Pick<CronCreatorAuthorityRunScope, "personalProfileId" | "personalEditsOnly">,
): CronCreatorAuthorityCapability | undefined;
export function createCronCreatorAuthorityCapability(
  runId: string,
  callerOrigin: CronScheduledToolCallerOrigin = { kind: "unknown" },
  managementEntitlement?: CronManagementEntitlement,
  isCurrent?: () => boolean,
  channelRequester?: CronAuthenticatedChannelRequester,
  callerScopedOrRequesterOwner?: true | CronCreatorAuthorityCapability["requesterOwner"],
  callerScopedOrPersonal?:
    | true
    | Pick<CronCreatorAuthorityRunScope, "personalProfileId" | "personalEditsOnly">,
  personalOrRequesterOwner?:
    | Pick<CronCreatorAuthorityRunScope, "personalProfileId" | "personalEditsOnly">
    | CronCreatorAuthorityCapability["requesterOwner"],
): CronCreatorAuthorityCapability | undefined {
  const normalizedRunId = runId.trim();
  if (!normalizedRunId) {
    return undefined;
  }
  const hasRequesterOwnerInArg6 =
    typeof callerScopedOrRequesterOwner === "object" && callerScopedOrRequesterOwner !== null;
  const hasRequesterOwnerInArg8 =
    typeof personalOrRequesterOwner === "object" &&
    personalOrRequesterOwner !== null &&
    "isCurrent" in personalOrRequesterOwner;
  const requesterOwner = hasRequesterOwnerInArg6
    ? callerScopedOrRequesterOwner
    : hasRequesterOwnerInArg8
      ? personalOrRequesterOwner
      : undefined;
  const callerScopedCreation =
    callerScopedOrRequesterOwner === true
      ? true
      : callerScopedOrPersonal === true
        ? true
        : undefined;
  const personal =
    typeof callerScopedOrPersonal === "object" && callerScopedOrPersonal !== null
      ? callerScopedOrPersonal
      : !hasRequesterOwnerInArg8
        ? (personalOrRequesterOwner as
            | Pick<CronCreatorAuthorityRunScope, "personalProfileId" | "personalEditsOnly">
            | undefined)
        : undefined;
  const scope = createCronCreatorAuthorityRunScope(
    normalizedRunId,
    callerOrigin,
    managementEntitlement,
    isCurrent,
    channelRequester,
    callerScopedCreation,
    personal,
  );
  if (requesterOwner) {
    Object.assign(scope, { requesterOwner });
  }
  return scope;
}

const activeCronCreatorAuthority = new AsyncContext<CronCreatorAuthorityRunScope>(
  Symbol("cronCreatorAuthority"),
);
const activeCronCreatorAuthorityResolver = new AsyncContext<CronCreatorAuthorityResolverScope>(
  Symbol("cronCreatorAuthorityResolver"),
);

function getCronManagementScope(runId: string | undefined) {
  const scope = activeCronCreatorAuthority.getStore();
  return scope && (scope.managementEntitlement || scope.personalProfileId) && scope.runId === runId
    ? scope
    : undefined;
}

/** A task tool may use the personal grant already issued to this run, not the session label. */
export function readPersonalCronGrant(runId: string | undefined) {
  const scope = getCronManagementScope(runId);
  return scope?.active && !scope.signal.aborted && scope.personalProfileId
    ? {
        profileId: scope.personalProfileId,
        editsOnly: scope.personalEditsOnly,
        callerScopedCreation: scope.callerScopedCreation,
      }
    : undefined;
}

/** Retain only the live Cron scope; late CLI admission still supplies caller authority. */
export function bindCronManagementToolConstruction(
  runId: string | undefined,
): (<T>(run: () => T) => T) | undefined {
  const scope = getCronManagementScope(runId?.trim());
  if (!scope) {
    return undefined;
  }
  return <T>(run: () => T): T => {
    if (!scope.active || scope.signal.aborted || scope.isCurrent?.() === false) {
      return activeCronCreatorAuthority.exit(run);
    }
    return activeCronCreatorAuthority.run(scope, run);
  };
}

/** Retain the exact scope for callbacks invoked outside their creation context. */
export function bindRequesterYieldCronAuthority(
  runId: string | undefined,
): (<T>(run: () => T) => T) | undefined {
  const scope = activeCronCreatorAuthority.getStore();
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  if (
    (!scope?.managementEntitlement && !scope?.personalProfileId && !scope?.requesterOwner) ||
    scope.runId !== runId ||
    !authority ||
    authority.operationalRunInstance.runId !== runId
  ) {
    return undefined;
  }
  return <T>(run: () => T): T => {
    const caller = getGatewayToolCallerIdentity()?.approvalAuthority;
    if (
      !scope.active ||
      scope.signal.aborted ||
      caller?.operationalRunInstance.instanceId !== authority.operationalRunInstance.instanceId ||
      !validateAgentRunDelegatedAuthority(authority)
    ) {
      return activeCronCreatorAuthority.exit(run);
    }
    return activeCronCreatorAuthority.run(scope, run);
  };
}

/** Capture live management and separately admitted owner identity before the requester yields. */
export function captureActiveRequesterContinuationAuthority(params: {
  runId: string;
  sessionKey: string;
  agentId: string;
}):
  | {
      sessionId: string;
      lifecycleGeneration: string;
      managementEntitlement?: CronManagementEntitlement;
      personalProfileId?: string;
      requesterOwner?: CronCreatorAuthorityCapability["requesterOwner"];
      isActive: () => boolean;
    }
  | undefined {
  const scope = activeCronCreatorAuthority.getStore();
  const caller = getGatewayToolCallerIdentity();
  const authority = caller?.approvalAuthority;
  const context = getAgentRunContext(params.runId);
  const sessionId = context?.sessionId;
  const hasManagementOrPersonal = Boolean(
    scope && !scope.personalEditsOnly && (scope.managementEntitlement || scope.personalProfileId),
  );
  if (
    !scope ||
    scope.runId !== params.runId ||
    (!hasManagementOrPersonal && !scope.requesterOwner) ||
    caller?.sessionKey !== params.sessionKey ||
    caller.agentId !== params.agentId ||
    context?.sessionKey !== params.sessionKey ||
    context.agentId !== params.agentId ||
    !sessionId ||
    !authority ||
    authority.operationalRunInstance.runId !== params.runId
  ) {
    return undefined;
  }
  const isActive = () => {
    try {
      caller.receiptAuthority?.();
      return (
        scope.active &&
        !scope.signal.aborted &&
        scope.isCurrent?.() !== false &&
        scope.requesterOwner?.isCurrent() !== false &&
        !caller.approvalSignals?.some((signal) => signal.aborted) &&
        getAgentRunContext(params.runId) === context &&
        validateAgentRunDelegatedAuthority(authority)
      );
    } catch {
      return false;
    }
  };
  return isActive()
    ? {
        sessionId,
        lifecycleGeneration: authority.lifecycleGeneration,
        managementEntitlement: scope.personalEditsOnly ? undefined : scope.managementEntitlement,
        personalProfileId: scope.personalEditsOnly ? undefined : scope.personalProfileId,
        requesterOwner: scope.requesterOwner,
        isActive,
      }
    : undefined;
}

/** Bind only the separately captured owner identity of an admitted requester continuation. */
export function bindRequesterOwnerIdentity(params: {
  runId?: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  commandOwnerOnly?: boolean;
  allowPreAdmission?: boolean;
}):
  | {
      isCurrent: () => boolean;
      assertCurrent: () => void;
      senderId?: string;
      channel?: string;
      accountId?: string;
      sourceTurnId?: string;
      chatId?: string;
      eventId?: string;
    }
  | undefined {
  const scope = activeCronCreatorAuthority.getStore();
  const owner = scope?.requesterOwner;
  const caller = getGatewayToolCallerIdentity();
  const context = params.runId ? getAgentRunContext(params.runId) : undefined;
  const authority = caller?.approvalAuthority ?? context?.delegatedAuthority;
  const requireAuthority = !params.allowPreAdmission || Boolean(authority);
  if (
    !scope ||
    !owner ||
    (params.commandOwnerOnly && !scope.managementEntitlement) ||
    scope.callerOrigin.kind !== "unknown" ||
    !scope.isCurrent ||
    !params.runId ||
    scope.runId !== params.runId ||
    !params.sessionKey ||
    !params.sessionId ||
    !params.agentId ||
    (caller
      ? caller.sessionKey !== params.sessionKey || caller.agentId !== params.agentId
      : false) ||
    context?.sessionKey !== params.sessionKey ||
    context.sessionId !== params.sessionId ||
    context.agentId !== params.agentId ||
    (requireAuthority &&
      (!authority ||
        authority.operationalRunInstance.runId !== params.runId ||
        !validateAgentRunDelegatedAuthority(authority)))
  ) {
    return undefined;
  }
  const runId = params.runId;
  let latchedAuthority = authority;
  const isCurrent = () => {
    try {
      caller?.receiptAuthority?.();
      const liveAuthority = caller?.approvalAuthority ?? context.delegatedAuthority;
      if (liveAuthority && !latchedAuthority) {
        latchedAuthority = liveAuthority;
      }
      return (
        scope.active &&
        !scope.signal.aborted &&
        scope.isCurrent?.() === true &&
        owner.isCurrent() &&
        !caller?.approvalSignals?.some((signal) => signal.aborted) &&
        getAgentRunContext(runId) === context &&
        (!latchedAuthority ||
          (liveAuthority === latchedAuthority &&
            latchedAuthority.operationalRunInstance.runId === runId &&
            validateAgentRunDelegatedAuthority(latchedAuthority)))
      );
    } catch {
      return false;
    }
  };
  return {
    isCurrent,
    senderId: owner.senderId,
    channel: owner.channel,
    accountId: owner.accountId,
    sourceTurnId: owner.sourceTurnId,
    chatId: owner.chatId,
    eventId: owner.eventId,
    assertCurrent: () => {
      if (!isCurrent()) {
        throw new Error("Requester owner identity is no longer active for this continuation");
      }
    },
  };
}
/** Bind at tool construction, never rediscover authority from model arguments or routes. */
export function bindCronManagementGrant(runId: string | undefined, config?: OpenClawConfig) {
  if (!isCronModelManagementAllowed(config)) {
    return undefined;
  }
  const scope = activeCronCreatorAuthority.getStore();
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  if (
    !scope?.managementEntitlement ||
    !scope.active ||
    scope.signal.aborted ||
    scope.isCurrent?.() === false ||
    scope.runId !== runId ||
    !authority ||
    authority.operationalRunInstance.runId !== runId ||
    !validateAgentRunDelegatedAuthority(authority)
  ) {
    return undefined;
  }
  const managementOnly = scope.callerOrigin.kind === "unknown" && !scope.callerScopedCreation;
  const allowsMethod = (method: string) =>
    !managementOnly ||
    CRON_MANAGEMENT_METHODS.some((allowed) => allowed === method) ||
    (Boolean(scope.personalProfileId) && (method === "cron.plan" || method === "cron.add"));
  return {
    managementOnly,
    allowsMethod,
    mint: (method: string, signal?: AbortSignal) => {
      if (!CRON_MANAGEMENT_METHODS.some((allowed) => allowed === method)) {
        if (!allowsMethod(method)) {
          throw new Error(
            "This management-only turn can only list, get, update, run, remove, or bind automations. Use the Automations page for other actions.",
          );
        }
        return undefined;
      }
      return mintCronCreatorAuthorityGrant(scope, signal, undefined, { method, authority });
    },
  };
}

/** Retains authenticated provenance before late CLI admission without execution authority. */
export function captureCronRequesterGrantIssuer(runId: string | undefined) {
  const creatorProfileId = requesterCreatorProfileId(
    getGatewayToolCallerIdentity()?.requesterOrigin,
  );
  const scope = activeCronCreatorAuthority.getStore();
  if (!scope || !hasCronAuthenticatedRequester(scope) || scope.runId !== runId) {
    return undefined;
  }
  return (
    authority: AgentRunDelegatedAuthority,
    signal?: AbortSignal,
    sourceIsCurrent?: () => boolean,
  ) => {
    const isCurrent = () =>
      authority.operationalRunInstance.runId === scope.runId &&
      validateAgentRunDelegatedAuthority(authority) &&
      sourceIsCurrent?.() !== false;
    return mintCronCreatorAuthorityGrant(
      scope,
      signal,
      undefined,
      undefined,
      "requester",
      isCurrent,
      creatorProfileId,
    );
  };
}

/** Captures authenticated requester facts independently of full tool-surface materialization. */
export function bindCronRequesterGrant(runId: string | undefined) {
  const issue = captureCronRequesterGrantIssuer(runId);
  const authority = getGatewayToolCallerIdentity()?.approvalAuthority;
  return issue &&
    authority &&
    authority.operationalRunInstance.runId === runId &&
    validateAgentRunDelegatedAuthority(authority)
    ? (signal?: AbortSignal) => issue(authority, signal)
    : undefined;
}

export function isFreshChannelCronAuthorityTurn(params: {
  messageProvider?: string;
  senderId?: string;
  scheduledAutomation?: boolean;
  isRoomEvent: boolean;
  inputProvenance?: unknown;
  spawnedBy?: string;
  suppressNextUserMessagePersistence?: boolean;
}): boolean {
  return (
    Boolean(params.messageProvider) &&
    Boolean(normalizeOptionalString(params.senderId)) &&
    !params.scheduledAutomation &&
    !params.isRoomEvent &&
    params.inputProvenance === undefined &&
    params.spawnedBy === undefined &&
    params.suppressNextUserMessagePersistence !== true
  );
}
/** Owns one explicitly transported creator-authority capability until run settlement. */
export function runWithCronCreatorAuthorityCapability<T>(
  scope: CronCreatorAuthorityCapability,
  run: () => T,
  signal?: AbortSignal,
): T {
  const revoke = () => revokeCronCreatorAuthorityRunScope(scope);
  signal?.addEventListener("abort", revoke, { once: true });
  if (signal?.aborted) {
    revoke();
  }
  try {
    const result = activeCronCreatorAuthority.run(scope, run);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).finally(() => {
        signal?.removeEventListener("abort", revoke);
        revoke();
      }) as T;
    }
    signal?.removeEventListener("abort", revoke);
    revoke();
    return result;
  } catch (error) {
    signal?.removeEventListener("abort", revoke);
    revoke();
    throw error;
  }
}

/** Installs an explicitly transported capability only for synchronous tool construction. */
export function runWithCronCreatorAuthorityCapabilityResolver<T>(params: {
  capability: CronCreatorAuthorityCapability | undefined;
  runId: string | undefined;
  resolve: CronCreatorAuthorityMaterializer;
  run: () => T;
}): T {
  const normalizedRunId = params.runId?.trim();
  const authority = params.capability;
  if (!normalizedRunId || authority?.active !== true || authority.runId !== normalizedRunId) {
    return params.run();
  }
  return activeCronCreatorAuthority.run(authority, () =>
    activeCronCreatorAuthorityResolver.run(
      { runId: normalizedRunId, resolve: params.resolve },
      params.run,
    ),
  );
}

/** Carries a bundled-Codex resolver through synchronous core tool construction. */
export function runWithCronCreatorAuthorityResolver<T>(params: {
  runId: string;
  resolve: CronCreatorAuthorityMaterializer;
  run: () => T;
}): T {
  return activeCronCreatorAuthorityResolver.run(
    { runId: params.runId.trim(), resolve: params.resolve },
    params.run,
  );
}

// Inbound message custody retains the sender for Fi reauthorization alone.
function hasRequesterIdentityOnly(scope: CronCreatorAuthorityRunScope): boolean {
  return Boolean(
    scope.requesterOwner && !scope.managementEntitlement && !hasCronAuthenticatedRequester(scope),
  );
}

/** Binds the resolver to the exact active run and revokes retained callbacks at settlement. */
export function bindActiveCronCreatorAuthorityResolver(
  runId: string | undefined,
): CronCreatorAuthorityResolver | undefined {
  const authority = activeCronCreatorAuthority.getStore();
  const resolver = activeCronCreatorAuthorityResolver.getStore();
  const normalizedRunId = runId?.trim();
  if (
    !normalizedRunId ||
    resolver?.runId !== normalizedRunId ||
    authority?.active !== true ||
    authority.runId !== normalizedRunId ||
    authority.personalEditsOnly ||
    ((authority.managementEntitlement ||
      (authority.personalProfileId && !authority.callerScopedCreation)) &&
      authority.callerOrigin.kind === "unknown") ||
    hasRequesterIdentityOnly(authority)
  ) {
    return undefined;
  }
  const resolve = resolver.resolve;
  const creatorProfileId = requesterCreatorProfileId(
    getGatewayToolCallerIdentity()?.requesterOrigin,
  );
  return async (options) => {
    // Tool callbacks can run after construction; retain the exact scope object
    // and let its owner revoke it when the admitted run settles.
    const operationSignal = options?.signal;
    authority.signal.throwIfAborted();
    operationSignal?.throwIfAborted();
    if (authority.isCurrent?.() === false) {
      throw new Error("This agent run is no longer active. Start a new turn to retry.");
    }
    const signal = operationSignal
      ? AbortSignal.any([authority.signal, operationSignal])
      : authority.signal;
    const snapshot = await resolve({ signal });
    authority.signal.throwIfAborted();
    operationSignal?.throwIfAborted();
    if (!authority.active) {
      authority.signal.throwIfAborted();
    }
    return Object.freeze({
      tools: snapshot.tools,
      provenance: snapshot.provenance,
      grant: mintCronCreatorAuthorityGrant(
        authority,
        operationSignal,
        snapshot.runtimeAuthority,
        undefined,
        "runtime",
        undefined,
        creatorProfileId,
      ),
      ...(snapshot.runtimeAuthority ? { holdsRuntimeAuthority: true as const } : {}),
    });
  };
}

/** Retains the exact admitted owner turn only while its run scope remains live. */
export function bindActiveOperatorTurnAuthority(runId: string | undefined):
  | {
      source: "channel-owner" | "local";
      assertActive: () => void;
    }
  | undefined {
  const authority = activeCronCreatorAuthority.getStore();
  const normalizedRunId = runId?.trim();
  if (
    !normalizedRunId ||
    authority?.active !== true ||
    authority.runId !== normalizedRunId ||
    authority.callerOrigin.kind === "unknown" ||
    hasRequesterIdentityOnly(authority)
  ) {
    return undefined;
  }
  return {
    source: authority.callerOrigin.kind === "local" ? "local" : "channel-owner",
    assertActive: () => {
      authority.signal.throwIfAborted();
      if (
        !authority.active ||
        authority.runId !== normalizedRunId ||
        authority.isCurrent?.() === false
      ) {
        authority.signal.throwIfAborted();
        throw new Error("The message turn has ended. Start a new turn to retry.");
      }
    },
  };
}
