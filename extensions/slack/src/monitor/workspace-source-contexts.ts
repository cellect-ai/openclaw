import type { WebClient } from "@slack/web-api";
import { registerChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import type { SlackMonitorContext } from "./context.js";
import type { createSlackDurableIngress } from "./ingress.js";
import type { SlackMessageHandler } from "./message-handler.js";
import { createSlackOperatorTurnRuntime, type SlackOperatorIngress } from "./operator-turn.js";
import { createSlackProjectionReader } from "./projection-reader.js";

/** Register source capabilities only after Slack verifies the installed workspace. */
export function registerSlackWorkspaceSourceContexts(params: {
  ctx: Pick<
    SlackMonitorContext,
    "accountId" | "botUserId" | "channelRuntime" | "readRuntimeContext"
  >;
  workspaceId: string;
  readClient: WebClient;
  writeClient: WebClient;
  durableIngress: Pick<
    ReturnType<typeof createSlackDurableIngress>,
    "acceptOperatorTurn" | "attachOperatorDispatch"
  >;
  handleSlackMessage: SlackMessageHandler;
  socketConnectedAt: () => number | undefined;
  abortSignal?: AbortSignal;
}) {
  const {
    ctx,
    workspaceId,
    readClient,
    writeClient,
    durableIngress,
    handleSlackMessage,
    socketConnectedAt,
    abortSignal,
  } = params;
  const operatorTurns = createSlackOperatorTurnRuntime({
    accountId: ctx.accountId,
    workspaceId,
    botUserId: ctx.botUserId,
    readClient,
    enqueue: durableIngress.acceptOperatorTurn,
    handleSlackMessage,
    authorize: async (turn, sessionKey) => {
      const verifier = ctx.channelRuntime?.runtimeContexts.get<{
        authorizeDispatch: (intent: SlackOperatorIngress, sessionKey: string) => Promise<boolean>;
      }>({ channelId: "slack", capability: "fi-operator-turn-authorization" });
      if (!verifier) {
        throw new Error("Fi operator turn verifier is unavailable");
      }
      return verifier.authorizeDispatch(turn, sessionKey);
    },
    assertAgentBinding: async (agentId) => {
      const current = (await ctx.readRuntimeContext()).cfg;
      if (
        !current.bindings?.some(
          (bind) =>
            bind.agentId === agentId &&
            bind.match.channel === "slack" &&
            bind.match.accountId === ctx.accountId,
        )
      ) {
        throw new Error("Slack operator turn agent has no explicit binding to the source account");
      }
    },
  });
  durableIngress.attachOperatorDispatch(operatorTurns.dispatch);
  registerChannelRuntimeContext({
    channelRuntime: ctx.channelRuntime,
    channelId: "slack",
    accountId: ctx.accountId,
    capability: "audited-operator-turn",
    context: { preflight: operatorTurns.preflight, enqueue: operatorTurns.enqueue },
    abortSignal,
  });
  registerChannelRuntimeContext({
    channelRuntime: ctx.channelRuntime,
    channelId: "slack",
    accountId: ctx.accountId,
    capability: "thread-read-projection",
    context: createSlackProjectionReader({
      client: readClient,
      writeClient,
      workspaceId,
      botUserId: ctx.botUserId,
      socketConnectedAt,
    }),
    abortSignal,
  });
}
