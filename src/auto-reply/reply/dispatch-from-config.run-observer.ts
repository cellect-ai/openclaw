import {
  combineAgentRunTerminalOutcomes,
  type AgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import { observeAgentRunStart } from "../agent-run-start.js";
import type { DispatchReplyOperationCoordinatorParams } from "./dispatch-from-config.types.js";

/** Retain the exact admitted run and sticky terminal failure for dispatch finalization. */
export function createDispatchAgentRunObserver(
  params: Pick<DispatchReplyOperationCoordinatorParams, "replyOptions" | "messageAuditTerminal">,
) {
  let agentRunId: string | undefined;
  let agentRunTerminalOutcome: AgentRunTerminalOutcome | undefined;
  return {
    getAgentRunId: () => agentRunId,
    getAgentRunTerminalOutcome: () => agentRunTerminalOutcome,
    markAgentRunFailed: () => {
      agentRunTerminalOutcome = combineAgentRunTerminalOutcomes(agentRunTerminalOutcome, "failed");
    },
    getReplyOptions: () => ({
      ...observeAgentRunStart(params.replyOptions, (start) => {
        agentRunId = start.runId;
        agentRunTerminalOutcome = combineAgentRunTerminalOutcomes(
          agentRunTerminalOutcome,
          "completed",
        );
        params.messageAuditTerminal?.observeRunId(start.runId);
      }),
      onAgentRunTerminalOutcome: (outcome: AgentRunTerminalOutcome) => {
        agentRunTerminalOutcome = combineAgentRunTerminalOutcomes(agentRunTerminalOutcome, outcome);
        params.replyOptions?.onAgentRunTerminalOutcome?.(outcome);
      },
    }),
  };
}
