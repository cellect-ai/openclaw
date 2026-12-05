import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import {
  isTransientNetworkError,
  retryAsync,
  sleepWithAbort,
} from "openclaw/plugin-sdk/retry-runtime";
import type { PluginHookToolContext } from "openclaw/plugin-sdk/types";
import { brokerToken, configFromRuntime, matrixConnection } from "./fi-delegation.js";
import {
  MATRIX_AUTHORIZATION_TIMEOUT_MS,
  UNAVAILABLE,
  DENIED,
  SILENT,
  type AuthorizationFailure,
  SOURCE_SESSION,
  AUDIENCE_CHANGED,
  type TurnAuthorship,
  MAX_CHILD_MS,
  type Turn,
  isPrivateSoleHuman,
  hasAuthorizationScope,
  isAuthorizedProof,
} from "./matrix-entitlements.policy.js";
import { SUBAGENT_RUN_REFUSAL } from "./matrix-subagent-guard.js";
import { logEntitlements, sessionThreadId, turnIds } from "./matrix-turn-origin.js";

export function createMatrixEntitlementAuthorization(
  api: OpenClawPluginApi,
  deps: {
    turns: Map<string, Turn>;
    childCurrent: (turn: Turn) => boolean;
    authorshipOf: (turn: Turn) => TurnAuthorship;
    noteChecked: (sessionKey: string) => void;
    noteAuthorship: (turn: Turn, result: object) => void;
    retireTurn: (runId: string) => void;
  },
) {
  const { turns, childCurrent, authorshipOf, noteChecked, noteAuthorship, retireTurn } = deps;
  const requestAuthorization = async (
    turn: Turn,
    policy?: true | "own-accounts" | "tenant-domain-admin",
    abortSignal?: AbortSignal,
    slackRequesterWorkspace = false,
    leaseRecheck = false,
  ) => {
    const config = configFromRuntime(api);
    const connection = matrixConnection(config, turn.accountId);
    const token = connection && brokerToken(connection);
    if (!hasAuthorizationScope(config, turn.agentId) || !connection || !token) {
      throw new Error(UNAVAILABLE);
    }
    // This POST only verifies current grants. Reuse the exact source and one
    // total budget; never retry a tool/business effect or refresh the deadline.
    const signal = AbortSignal.any([
      AbortSignal.timeout(MATRIX_AUTHORIZATION_TIMEOUT_MS),
      turn.authorization.signal,
      ...(abortSignal ? [abortSignal] : []),
    ]);
    const url = `${connection.baseUrl.replace(/\/+$/, "")}/api/threads/agent-authorize`;
    const init = {
      method: "POST",
      signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        roomId: turn.roomId,
        agentId: turn.agentId,
        ...(turn.mode === "voice"
          ? { mode: "voice", speakerMxid: turn.senderId, threadRootEventId: turn.threadRootEventId }
          : { eventId: turn.eventId }),
        ...(leaseRecheck || policy ? { recheck: true } : {}),
        ...(policy ? { googleRequester: policy } : {}),
        ...(slackRequesterWorkspace ? { slackRequesterWorkspace: true } : {}),
      }),
    };
    const transientResponse = new Error("Fi authorization temporarily unavailable");
    return retryAsync(
      async () => {
        signal.throwIfAborted();
        const response = await fetch(url, init);
        signal.throwIfAborted();
        if ([500, 502, 503, 504].includes(response.status)) {
          await response.body?.cancel();
          throw transientResponse;
        }
        return response;
      },
      {
        attempts: 4,
        minDelayMs: 3_000,
        maxDelayMs: 12_000,
        jitter: 0,
        shouldRetry: (error) =>
          !signal.aborted && (error === transientResponse || isTransientNetworkError(error)),
        onRetry: ({ err, attempt }) =>
          logEntitlements({
            phase: "verification",
            agentId: turn.agentId,
            accountId: turn.accountId,
            outcome: "retrying",
            reason: err === transientResponse ? "service_unavailable" : "transport_unavailable",
            attempt,
            ...turnIds(turn),
          }),
        sleep: (ms) => sleepWithAbort(ms, signal),
      },
    );
  };

  // A child is never more private than its parent: the lower of the two holds.
  const parentPrivate = (turn: Turn): boolean =>
    !turn.parentRunId || turns.get(turn.parentRunId)?.privateSoleHuman === true;

  const capture = (context: OpenClawPluginToolContext) => {
    const runId = context.runId;
    const turn = runId ? turns.get(runId) : undefined;
    // A child has no message of its own: what the host names must be absent or the parent's.
    const absentOr = (value: unknown, expected: unknown) =>
      value === undefined || value === expected;
    if (
      !runId ||
      !turn?.admitted ||
      turn.settled ||
      SOURCE_SESSION.test(context.sessionKey ?? "") ||
      turn.agentId !== context.agentId ||
      turn.sessionKey !== context.sessionKey ||
      (turn.parentRunId
        ? !childCurrent(turn) ||
          turn.mode !== "text" ||
          !absentOr(context.messageChannel, "matrix") ||
          !absentOr(context.agentAccountId, turn.accountId) ||
          !absentOr(context.nativeChannelId, turn.roomId) ||
          !absentOr(context.requesterSenderId, turn.senderId) ||
          !absentOr(context.currentMessageId, turn.eventId)
        : context.messageChannel !== "matrix" ||
          turn.accountId !== context.agentAccountId ||
          turn.roomId !== context.nativeChannelId ||
          turn.senderId !== context.requesterSenderId ||
          (turn.mode === "text"
            ? turn.eventId !== context.currentMessageId
            : context.currentMessageId !== undefined ||
              sessionThreadId(turn.sessionKey) !== turn.threadRootEventId))
    ) {
      return undefined;
    }
    const assertCurrent = () => {
      turn.continuation?.assertCurrent();
      context.assertInvocationCurrent?.();
      if (
        turns.get(runId) !== turn ||
        !turn.admitted ||
        turn.settled ||
        (turn.parentRunId !== undefined && !childCurrent(turn))
      ) {
        throw new Error(UNAVAILABLE);
      }
    };
    assertCurrent();
    return Object.freeze({
      mode: turn.mode,
      /** Fi's authorship of the turn's message, read at use: tools refuse a send under a brief themselves too. */
      get authorship() {
        return authorshipOf(turn);
      },
      assertCurrent,
      workbookProof() {
        assertCurrent();
        const config = configFromRuntime(api);
        const root = sessionThreadId(turn.sessionKey);
        if (
          !hasAuthorizationScope(config, turn.agentId) ||
          (config.tenantOrgId && config.tenantOrgId !== turn.orgId) ||
          !turn.externalInput ||
          !["cellect-main", "cellect-fi-admin", "cellect-fi-user"].includes(turn.agentId) ||
          turn.mode !== "text" ||
          !root ||
          !turn.orgId
        ) {
          return undefined;
        }
        return {
          agentId: turn.agentId,
          runId,
          sessionKey: turn.sessionKey,
          roomId: turn.roomId,
          eventId: turn.eventId,
          threadRootEventId: root,
          senderMxid: turn.senderId,
          accountId: turn.accountId,
          orgId: turn.orgId,
          signal: turn.authorization.signal,
          assertCurrent() {
            assertCurrent();
            const current = configFromRuntime(api);
            if (
              !hasAuthorizationScope(current, turn.agentId) ||
              (current.tenantOrgId && current.tenantOrgId !== turn.orgId)
            ) {
              throw new Error(UNAVAILABLE);
            }
          },
        };
      },
      async authorizeRequester(
        policy: true | "own-accounts" | "tenant-domain-admin",
        abortSignal?: AbortSignal,
      ) {
        assertCurrent();
        abortSignal?.throwIfAborted();
        if (![true, "own-accounts", "tenant-domain-admin"].includes(policy)) {
          throw new Error(UNAVAILABLE);
        }
        const wasPrivateSoleHuman = turn.privateSoleHuman;
        noteChecked(turn.sessionKey);
        let result: unknown;
        try {
          const response = await requestAuthorization(turn, policy, abortSignal);
          if (!response.ok) {
            throw new Error(response.status === 403 ? DENIED : UNAVAILABLE);
          }
          result = await response.json();
          turn.continuation?.assertCurrent();
          assertCurrent();
          abortSignal?.throwIfAborted();
          if (!isAuthorizedProof(api, turn, result)) {
            throw new Error(UNAVAILABLE);
          }
        } catch (error) {
          turn.privateSoleHuman = false;
          throw error;
        }
        noteAuthorship(turn, result);
        const nextPrivate = isPrivateSoleHuman(result) && parentPrivate(turn);
        turn.privateSoleHuman = nextPrivate;
        if (wasPrivateSoleHuman && !nextPrivate) {
          throw new Error(AUDIENCE_CHANGED);
        }
        return result;
      },
    });
  };

  const runAuthorize = async (
    turn: Turn,
    requester?: { workspaceId: string; resolve: (senderId: string) => void },
    abortSignal?: AbortSignal,
  ): Promise<AuthorizationFailure | undefined> => {
    const fail = (failure: AuthorizationFailure): AuthorizationFailure => {
      // Only a successful check re-establishes the audience; failures leave it unknown.
      turn.privateSoleHuman = false;
      return failure;
    };
    noteChecked(turn.sessionKey);
    try {
      turn.continuation?.assertCurrent();
      if (!hasAuthorizationScope(configFromRuntime(api), turn.agentId)) {
        return fail(UNAVAILABLE);
      }
      const response = await requestAuthorization(
        turn,
        requester ? true : undefined,
        abortSignal,
        Boolean(requester),
      );
      if (response.status === 403) {
        return fail(DENIED);
      }
      if (!response.ok) {
        return fail(UNAVAILABLE);
      }
      const result: unknown = await response.json();
      turn.continuation?.assertCurrent();
      if (
        turn.mode === "text" &&
        result &&
        typeof result === "object" &&
        "ok" in result &&
        result.ok === false &&
        "respond" in result &&
        result.respond === false
      ) {
        return fail(SILENT);
      }
      if (!isAuthorizedProof(api, turn, result)) {
        return fail(UNAVAILABLE);
      }
      turn.orgId = result.orgId;
      if ("operatorTurn" in result && result.operatorTurn === true) turn.operatorTurn = true;
      const requesterEmail =
        "requesterEmail" in result &&
        typeof result.requesterEmail === "string" &&
        result.requesterEmail.includes("@") &&
        result.requesterEmail.trim().length <= 320 &&
        !/[\r\n]/.test(result.requesterEmail)
          ? result.requesterEmail.trim().toLowerCase()
          : undefined;
      if (requesterEmail) {
        turn.requesterEmail = requesterEmail;
      } else {
        delete turn.requesterEmail;
      }
      noteAuthorship(turn, result);
      turn.privateSoleHuman = isPrivateSoleHuman(result) && parentPrivate(turn);
      if (requester) {
        const identity = "googleRequester" in result ? result.googleRequester : undefined;
        if (
          !identity ||
          typeof identity !== "object" ||
          !("matrixUserId" in identity) ||
          identity.matrixUserId !== turn.senderId ||
          !("slackUserId" in identity) ||
          typeof identity.slackUserId !== "string" ||
          !/^[UW][A-Z0-9]+$/.test(identity.slackUserId) ||
          !("workspaceId" in identity) ||
          identity.workspaceId !== requester.workspaceId
        ) {
          return fail(UNAVAILABLE);
        }
        requester.resolve(identity.slackUserId);
      }
      return undefined;
    } catch {
      return fail(UNAVAILABLE);
    }
  };

  /**
   * Coalesce strictly concurrent in-flight plain authorization checks on the
   * exact same Turn (e.g. parallel tool calls within a single model step).
   * Cleared immediately on settlement so every sequential tool call still
   * performs a live Fi grant and revocation check.
   */
  const awaitSharedAuthorize = (
    inFlight: NonNullable<Turn["inFlightAuthorize"]>,
    abortSignal?: AbortSignal,
  ): Promise<AuthorizationFailure | undefined> => {
    if (!abortSignal) {
      return inFlight.promise.finally(() => {
        inFlight.activeCallers -= 1;
      });
    }
    return new Promise<AuthorizationFailure | undefined>((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        inFlight.activeCallers -= 1;
        if (inFlight.activeCallers <= 0) {
          inFlight.controller.abort(abortSignal.reason);
        }
        resolve(UNAVAILABLE);
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      void inFlight.promise.then((result) => {
        if (settled) {
          return;
        }
        settled = true;
        abortSignal.removeEventListener("abort", onAbort);
        inFlight.activeCallers -= 1;
        resolve(result);
      });
    });
  };

  const authorize = (
    turn: Turn,
    requester?: { workspaceId: string; resolve: (senderId: string) => void },
    abortSignal?: AbortSignal,
  ): Promise<AuthorizationFailure | undefined> => {
    if (requester || !turn.admitted) {
      return runAuthorize(turn, requester, abortSignal);
    }
    if (abortSignal?.aborted) {
      if (!turn.inFlightAuthorize) {
        turn.privateSoleHuman = false;
        noteChecked(turn.sessionKey);
      }
      return Promise.resolve(UNAVAILABLE);
    }
    let inFlight = turn.inFlightAuthorize;
    if (inFlight) {
      inFlight.activeCallers += 1;
      return awaitSharedAuthorize(inFlight, abortSignal);
    }
    const controller = new AbortController();
    const wasPrivateSoleHuman = turn.privateSoleHuman;
    const created: NonNullable<Turn["inFlightAuthorize"]> = {
      promise: undefined as unknown as Promise<AuthorizationFailure | undefined>,
      controller,
      activeCallers: 1,
      wasPrivateSoleHuman,
    };
    turn.inFlightAuthorize = created;
    created.promise = runAuthorize(turn, undefined, controller.signal).finally(() => {
      if (turn.inFlightAuthorize === created) {
        turn.inFlightAuthorize = undefined;
      }
    });
    inFlight = created;
    return awaitSharedAuthorize(inFlight, abortSignal);
  };

  const watchOperatorLease = (runId: string, turn: Turn) => {
    if (!turn.operatorTurn || turn.operatorLeaseTimer) return;
    const current = () =>
      turns.get(runId) === turn &&
      turn.admitted &&
      !turn.settled &&
      (!turn.parentRunId || childCurrent(turn));
    const tick = async () => {
      turn.operatorLeaseTimer = undefined;
      if (!current()) return;
      try {
        turn.continuation?.assertCurrent();
        const response = await requestAuthorization(turn, undefined, undefined, false, true);
        const result: unknown = response.ok ? await response.json() : undefined;
        if (!current()) return;
        if (
          response.status === 403 ||
          (response.ok &&
            (!isAuthorizedProof(api, turn, result) ||
              !("operatorTurn" in result) ||
              result.operatorTurn !== true))
        ) {
          retireTurn(runId);
          return;
        }
      } catch {
        // A temporary outage cannot extend authority. Fi independently
        // expires the lease and every tool still checks its live permissions.
      }
      if (current()) watchOperatorLease(runId, turn);
    };
    turn.operatorLeaseTimer = setTimeout(() => void tick(), 5 * 60_000);
    turn.operatorLeaseTimer.unref?.();
  };

  /**
   * A child of an admitted text turn acts for exactly the parent's person, room,
   * event, agent and org, which it copies and never supplies; Fi re-admits it
   * against that person's current grants. Nesting and voice parents are refused.
   */
  const admitChild = async (
    context: { runId?: string; agentId?: string; accountId?: string; sessionKey?: string },
    lineage: NonNullable<PluginHookToolContext["spawnedFrom"]>,
  ) => {
    const runId = context.runId;
    const parent = turns.get(lineage.parentRunId);
    const refuse = (reason: string) => {
      logEntitlements(
        {
          phase: "admission",
          agentId: context.agentId ?? null,
          accountId: context.accountId ?? null,
          outcome: "unavailable",
          reason: "subagent_run",
          roomId: parent?.roomId ?? null,
        },
        reason,
      );
      return { handled: true, reply: { text: SUBAGENT_RUN_REFUSAL } };
    };
    try {
      lineage.assertCurrent();
    } catch {
      if (runId) {
        retireTurn(runId);
      }
      return refuse("subagent_lineage");
    }
    if (
      !runId ||
      !context.sessionKey ||
      lineage.childRunId !== runId ||
      lineage.childSessionKey !== context.sessionKey ||
      lineage.childAgentId !== context.agentId ||
      lineage.completionTarget !== "parent" ||
      !parent?.admitted ||
      parent.parentRunId ||
      parent.mode !== "text" ||
      !parent.orgId ||
      parent.agentId !== context.agentId ||
      parent.agentId !== lineage.parentAgentId ||
      parent.sessionKey !== lineage.parentSessionKey ||
      parent.accountId !== context.accountId
    ) {
      if (runId) {
        retireTurn(runId);
      }
      return refuse("subagent_parent");
    }
    const child: Turn = {
      externalInput: false,
      admitted: false,
      authorization: new AbortController(),
      agentId: parent.agentId,
      accountId: parent.accountId,
      roomId: parent.roomId,
      mode: "text",
      eventId: parent.eventId,
      senderId: parent.senderId,
      sessionKey: context.sessionKey,
      orgId: parent.orgId,
      // A child of a brief is a brief too.
      ...(parent.authorship ? { authorship: parent.authorship } : {}),
      parentRunId: lineage.parentRunId,
      lineage,
      children: new Set(),
      expiresAt: Math.min(lineage.expiresAt, Date.now() + MAX_CHILD_MS),
    };
    retireTurn(runId);
    turns.set(runId, child);
    parent.children.add(runId);
    if (parent.pendingSpawns) {
      parent.pendingSpawns -= 1;
    }
    const failure = await authorize(child);
    if (turns.get(runId) !== child || !childCurrent(child)) {
      if (turns.get(runId) === child) {
        retireTurn(runId);
      }
      return refuse("subagent_parent");
    }
    logEntitlements({
      phase: "admission",
      roomId: child.roomId,
      agentId: child.agentId,
      accountId: child.accountId,
      mode: child.mode,
      outcome:
        failure === SILENT
          ? "silent"
          : failure
            ? failure === DENIED
              ? "denied"
              : "unavailable"
            : "admitted",
      subagent: true,
      ...turnIds(child),
    });
    if (failure) {
      retireTurn(runId);
      return {
        handled: true,
        reply: { text: failure === SILENT ? SUBAGENT_RUN_REFUSAL : failure },
      };
    }
    child.admitted = true;
    watchOperatorLease(runId, child);
    return undefined;
  };
  return { capture, authorize, admitChild, watchOperatorLease };
}
