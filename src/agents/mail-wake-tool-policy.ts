/**
 * What a Fi mail wake may do outside its own turn.
 *
 * A mail wake holds the Fi mail source receipt for its own run only. Work that
 * would continue elsewhere (another session, a sub-agent that can act, a new or
 * changed automation) cannot carry that receipt, so it is refused. Two calls
 * stay inside the run and are allowed:
 * - `automations` `record_result`: reports this run's outcome, which the
 *   unattended-run guidance asks every run to do;
 * - `sessions_spawn` of a read-only helper, when the spawn tool will enforce
 *   it (see `wake-turn-subagent-policy.ts`).
 */
import { isAutomationsToolName } from "./tools/automations-tool-name.js";

const MAIL_WAKE_CONTINUATION_TOOLS = new Set(["sessions_spawn", "sessions_send", "subagents"]);

/** The only automations action that acts on this run alone. */
const MAIL_WAKE_RUN_AUTOMATION_ACTIONS = new Set(["record_result"]);

export const MAIL_WAKE_AUTOMATIONS_REFUSAL =
  "In a mail wake the automations tool only records this run's result (action record_result). Creating, changing, running or scheduling automations is not available here: finish the work in this turn, or record the result as needs_attention with what the owner must do.";

export const MAIL_WAKE_CONTINUATION_REFUSAL =
  "This mail wake must keep its source custody in the current turn: sending to other sessions, steering sub-agents and opening helpers that can act are not available here. Finish the work in this turn; a read-only helper is allowed when this turn has no person behind it.";

function readAction(params: unknown): string | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const action = (params as Record<string, unknown>).action;
  return typeof action === "string" ? action.trim().toLowerCase() : undefined;
}

/**
 * The refusal for this call in a mail wake, or undefined when it may run.
 * `toolName` is the normalized policy name.
 */
export function resolveMailWakeToolRefusal(params: {
  toolName: string;
  toolParams: unknown;
  /** True when sessions_spawn will open only a read-only helper for this turn. */
  readOnlySpawn: boolean;
}): string | undefined {
  if (isAutomationsToolName(params.toolName)) {
    const action = readAction(params.toolParams);
    return action && MAIL_WAKE_RUN_AUTOMATION_ACTIONS.has(action)
      ? undefined
      : MAIL_WAKE_AUTOMATIONS_REFUSAL;
  }
  if (!MAIL_WAKE_CONTINUATION_TOOLS.has(params.toolName)) {
    return undefined;
  }
  return params.toolName === "sessions_spawn" && params.readOnlySpawn
    ? undefined
    : MAIL_WAKE_CONTINUATION_REFUSAL;
}
