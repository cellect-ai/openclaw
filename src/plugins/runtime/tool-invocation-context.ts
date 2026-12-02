import { AsyncContext } from "../../shared/async-context.js";
import type { OpenClawPluginToolContext } from "../tool-types.js";

type InvocationContext = Readonly<
  Pick<
    OpenClawPluginToolContext,
    | "agentId"
    | "agentAccountId"
    | "messageChannel"
    | "requesterSenderId"
    | "runId"
    | "sessionKey"
    | "sessionId"
    | "hookSourceLockCapability"
    | "hookMailWakeSessionKey"
    | "hostMailWakeEnvironment"
    | "hostHookFiEnvironment"
    | "assertInvocationCurrent"
  >
>;

const current = new AsyncContext<{ name: string; context: InvocationContext }>(
  Symbol.for("openclaw.pluginToolInvocationContext"),
);

/** Host-only binding for cross-plugin handoffs. No identities are taken from tool arguments. */
export async function withPluginToolInvocationContext<T>(
  name: string,
  host: OpenClawPluginToolContext | undefined,
  execute: () => Promise<T>,
): Promise<T> {
  const assertHostCurrent = host?.assertInvocationCurrent;
  if (!host || !assertHostCurrent || host.messageChannel !== "matrix") {
    return current.run(undefined, execute);
  }
  let active = true;
  const context = Object.freeze({
    agentId: host.agentId,
    agentAccountId: host.agentAccountId,
    messageChannel: host.messageChannel,
    requesterSenderId: host.requesterSenderId,
    runId: host.runId,
    sessionKey: host.sessionKey,
    sessionId: host.sessionId,
    hookSourceLockCapability: host.hookSourceLockCapability,
    hookMailWakeSessionKey: host.hookMailWakeSessionKey,
    hostMailWakeEnvironment: host.hostMailWakeEnvironment,
    hostHookFiEnvironment: host.hostHookFiEnvironment,
    assertInvocationCurrent() {
      if (!active) {
        throw new Error("Plugin tool invocation is no longer current");
      }
      assertHostCurrent();
    },
  });
  try {
    return await current.run({ name, context }, execute);
  } finally {
    active = false;
  }
}

/** Read the host-stamped Matrix context only while executing the named tool. Not a grant. */
export function readMatrixPluginToolInvocation(name: string): InvocationContext | undefined {
  const binding = current.getStore();
  return binding?.name === name ? binding.context : undefined;
}
