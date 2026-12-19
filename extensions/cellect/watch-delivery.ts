import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { brokerToken, rawFiPluginConfig, resolveFiUserPluginConfig } from "./fi-delegation.js";

const WATCH_AGENTS = ["cellect-fi-user", "cellect-fi-admin"] as const;
type WatchAgent = (typeof WATCH_AGENTS)[number];
const KEYED_AGENT = /^agent:(cellect-fi-user|cellect-fi-admin):hook:fi-watch:/i;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Who an agent watch update speaks for: Fi checks the `fwa:` receipt against its
 * running wake job and names the owner. The caller selects neither. Fi binds the
 * receipt to one agent; a bare session key does not name it, so each Fi tier is
 * asked and Fi refuses the one that is not the wake's.
 */
export async function resolveAgentWatchDelivery(
  cfg: OpenClawConfig,
  input: { watchAttestation: string; childSessionKey: string },
  signal?: AbortSignal,
): Promise<{ ownerEmail: string; agentId: WatchAgent }> {
  const raw = rawFiPluginConfig(cfg);
  // As for review delivery: explicit private routing only, never the cross-tenant operator.
  // Accept either top-level baseUrl/brokerTokenEnv or an explicit matrixEnvironments.prod entry.
  const prodRoute = raw?.matrixEnvironments?.prod;
  const baseUrl = raw?.baseUrl?.trim() || prodRoute?.baseUrl?.trim();
  const brokerTokenEnv = raw?.brokerTokenEnv?.trim() || prodRoute?.brokerTokenEnv?.trim();
  if (!baseUrl || !brokerTokenEnv || raw?.operatorAgentId !== undefined) {
    throw new Error("watch_delivery_unavailable");
  }
  const config = resolveFiUserPluginConfig(raw);
  const token = brokerToken({ brokerTokenEnv });
  if (!config.tenantOrgId || config.tenantOrgConflict || !token) {
    throw new Error("watch_delivery_unavailable");
  }
  const keyed = KEYED_AGENT.exec(input.childSessionKey)?.[1]?.toLowerCase() as
    | WatchAgent
    | undefined;
  for (const agentId of keyed ? [keyed] : WATCH_AGENTS) {
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, "")}/api/openclaw-user-delegation/resolve`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          agentId,
          watchAttestation: input.watchAttestation,
          sessionKey: input.childSessionKey,
        }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
        cache: "no-store",
      },
    );
    if (response.status === 403) {
      await response.body?.cancel();
      continue;
    }
    const data = (await response.json().catch(() => null)) as {
      ok?: unknown;
      user?: { email?: unknown };
      requester?: { channel?: unknown; email?: unknown };
    } | null;
    const email = data?.user?.email;
    if (
      !response.ok ||
      data?.ok !== true ||
      data.requester?.channel !== "watch" ||
      typeof email !== "string" ||
      !EMAIL.test(email) ||
      data.requester.email !== email
    ) {
      throw new Error("watch_delivery_forbidden");
    }
    return { ownerEmail: email, agentId };
  }
  throw new Error("watch_delivery_forbidden");
}
