import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { AuthorizationFailure, Turn } from "./matrix-entitlements.policy.js";
import { logEntitlements } from "./matrix-turn-origin.js";

type SlackRequester = {
  sessionKey: string;
  accountId: string;
  senderId: string;
  workspaceId: string;
};

/** One cellect instance's admitted turns and the Fi check that owns them. */
export type MatrixRequesterTurnSource = {
  turns: ReadonlyMap<string, Turn>;
  authorize: (
    turn: Turn,
    requester: { workspaceId: string; resolve: (senderId: string) => void },
  ) => Promise<AuthorizationFailure | undefined>;
};

const SOURCES_KEY = Symbol.for("openclaw.cellect.matrix-requester-turn-sources");

/**
 * Every live cellect instance in this process. The gateway can hold more than
 * one plugin load: the instance whose hooks admitted a Matrix turn is not
 * always the one registered in the Slack plugin's runtime-context registry.
 * Looking only at the registering instance's own turns made every Fi-chat
 * Slack read fail with no_matching_turn (activeTurns: 0).
 */
function liveSources(): Set<MatrixRequesterTurnSource> {
  const holder = globalThis as { [SOURCES_KEY]?: Set<MatrixRequesterTurnSource> };
  return (holder[SOURCES_KEY] ??= new Set());
}

/**
 * Maps the requester of an admitted, unsettled, top-level Matrix turn to their
 * Fi-linked Slack user. The exact host tuple must match one turn across all
 * live instances; Fi rechecks the actual sender's current grants every time.
 * Any miss, ambiguity or refusal returns undefined so the Slack read is denied.
 */
export function createMatrixRequesterSlackIdentity(own: MatrixRequesterTurnSource) {
  const resolveSender = async (requester: SlackRequester): Promise<string | undefined> => {
    if (!/^T[A-Z0-9]+$/.test(requester.workspaceId)) {
      logEntitlements({
        phase: "slack_requester",
        accountId: requester.accountId,
        outcome: "denied",
        reason: "invalid_workspace",
      });
      return undefined;
    }
    const sources = liveSources();
    let selected: { source: MatrixRequesterTurnSource; runId: string; turn: Turn } | undefined;
    let activeTurns = 0;
    for (const source of sources) {
      for (const [runId, turn] of source.turns) {
        activeTurns += 1;
        if (
          turn.admitted &&
          !turn.parentRunId &&
          !turn.settled &&
          turn.sessionKey === requester.sessionKey &&
          turn.accountId === requester.accountId &&
          turn.senderId === requester.senderId
        ) {
          if (selected) {
            logEntitlements({
              phase: "slack_requester",
              accountId: requester.accountId,
              outcome: "denied",
              reason: "ambiguous_turn",
            });
            return undefined;
          }
          selected = { source, runId, turn };
        }
      }
    }
    if (!selected) {
      logEntitlements({
        phase: "slack_requester",
        accountId: requester.accountId,
        outcome: "denied",
        reason: "no_matching_turn",
        activeTurns,
        instances: sources.size,
        ownTurns: own.turns.size,
      });
      return undefined;
    }
    const { source, runId, turn } = selected;
    const wasPrivateSoleHuman = turn.privateSoleHuman;
    let senderId: string | undefined;
    // Fi's existing requester mapping rechecks the actual sender's current
    // private-conversation grants; the mapping is never retained on a turn.
    const failure = await source.authorize(turn, {
      workspaceId: requester.workspaceId,
      resolve: (resolved) => {
        senderId = resolved;
      },
    });
    const allowed =
      !failure &&
      sources.has(source) &&
      source.turns.get(runId) === turn &&
      turn.admitted &&
      !turn.settled &&
      !(wasPrivateSoleHuman && !turn.privateSoleHuman);
    if (!allowed) {
      logEntitlements({
        phase: "slack_requester",
        roomId: turn.roomId,
        agentId: turn.agentId,
        accountId: turn.accountId,
        outcome: "denied",
        reason: failure ? "authorize_failed" : "turn_state_changed",
      });
      return undefined;
    }
    if (!senderId) {
      logEntitlements({
        phase: "slack_requester",
        roomId: turn.roomId,
        agentId: turn.agentId,
        accountId: turn.accountId,
        outcome: "denied",
        reason: "no_linked_slack_user",
      });
      return undefined;
    }
    logEntitlements({
      phase: "slack_requester",
      roomId: turn.roomId,
      agentId: turn.agentId,
      accountId: turn.accountId,
      outcome: "resolved",
      turnOwner: source === own ? "self" : "peer_instance",
    });
    return senderId;
  };
  return { resolveSender };
}

/** Publishes this instance's turns and the Slack-facing resolver; dispose withdraws both. */
export function registerMatrixRequesterSlackIdentity(
  api: OpenClawPluginApi,
  own: MatrixRequesterTurnSource,
): { dispose: () => void } {
  const sources = liveSources();
  sources.add(own);
  const lease = api.runtime.channel?.runtimeContexts?.register({
    channelId: "matrix",
    capability: "requester-slack-identity",
    context: createMatrixRequesterSlackIdentity(own),
  });
  return {
    dispose: () => {
      sources.delete(own);
      lease?.dispose();
    },
  };
}
