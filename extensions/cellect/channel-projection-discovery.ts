import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import type { SlackThreadReader } from "./channel-projection-publisher.js";
import { CHANNEL_SESSION } from "./channel-projection-session.js";
import type { createProjectionInventoryCache } from "./projection-inventory.js";
import { createReconcileYield } from "./reconciliation-yield.js";

type ReadInventory = Awaited<ReturnType<ReturnType<typeof createProjectionInventoryCache>["read"]>>;
type SourceInventory = ReadInventory["source"];

async function buildChannelDiscovery(
  api: OpenClawPluginApi,
  { source, assertCurrent }: ReadInventory,
  signal: AbortSignal,
) {
  const { bindings, configured, sessionKeys } = source;
  const checkpoint = createReconcileYield(signal);
  const bindingBySessionKey = new Map<string, (typeof bindings)[number]>();
  for (const binding of bindings) {
    const pause = checkpoint();
    if (pause) {
      await pause;
      assertCurrent();
    }
    bindingBySessionKey.set(binding.sessionKey, binding);
  }
  const accountsByAgentChannel = new Map<string, Set<string>>();
  const resolveAccount = (
    agentId: string,
    channelId: string,
    sessionKey: string,
    stored?: string,
  ) => {
    const channel = channelId.toUpperCase();
    const cacheKey = `${agentId}\0${channel}`;
    let accounts = accountsByAgentChannel.get(cacheKey);
    if (!accounts) {
      accounts = new Set<string>();
      for (const binding of configured) {
        if (
          binding.agentId === agentId &&
          binding.match.accountId &&
          (!binding.match.peer || binding.match.peer.id.toUpperCase() === channel)
        ) {
          accounts.add(binding.match.accountId);
        }
      }
      accountsByAgentChannel.set(cacheKey, accounts);
    }
    const durable = bindingBySessionKey.get(sessionKey)?.sourceAccountId;
    if (durable) {
      return accounts.has(durable) ? durable : undefined;
    }
    return stored && accounts.has(stored)
      ? stored
      : accounts.size === 1
        ? accounts.values().next().value
        : undefined;
  };
  const rootIdentity = (sessionKey: string, accountId: string) => {
    const match = CHANNEL_SESSION.exec(sessionKey);
    const reader = api.runtime.channel.runtimeContexts.get<SlackThreadReader>({
      channelId: "slack",
      accountId,
      capability: "thread-read-projection",
    });
    return match && reader
      ? `${reader.workspaceId}:${match[2]?.toUpperCase()}:${match[3]}`
      : undefined;
  };
  const bindingKeys: string[] = [];
  const identities = new Map<string, string>();
  const knownRoots = new Set<string>();
  const unavailableSessions = new Set<string>();
  for (const { sessionKey } of bindings) {
    const pause = checkpoint();
    if (pause) {
      await pause;
      assertCurrent();
    }
    const [, agentId, channelId] = CHANNEL_SESSION.exec(sessionKey) ?? [];
    if (!agentId || !channelId) {
      continue;
    }
    bindingKeys.push(sessionKey);
    const accountId = resolveAccount(agentId, channelId, sessionKey);
    const identity = accountId && rootIdentity(sessionKey, accountId);
    if (identity) {
      knownRoots.add(identity);
      identities.set(sessionKey, identity);
    } else {
      unavailableSessions.add(sessionKey);
    }
  }
  const discovered = new Map<
    string,
    { sessionKey: string; accountId: string; roomId?: undefined }
  >();
  for (const [agentId, keys] of sessionKeys) {
    for (const sessionKey of keys) {
      const pause = checkpoint();
      if (pause) {
        await pause;
        assertCurrent();
      }
      const [, sourceAgentId, channelId] = CHANNEL_SESSION.exec(sessionKey) ?? [];
      if (sourceAgentId !== agentId || !channelId) {
        continue;
      }
      const accountId = resolveAccount(agentId, channelId, sessionKey);
      const identity = accountId && rootIdentity(sessionKey, accountId);
      if (identity && (knownRoots.has(identity) || discovered.has(identity))) {
        continue;
      }
      const entry = await getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest" });
      assertCurrent();
      if (entry?.archivedAt !== undefined) {
        continue;
      }
      if (!accountId || !identity) {
        unavailableSessions.add(sessionKey);
        continue;
      }
      discovered.set(identity, { sessionKey, accountId });
    }
  }
  return {
    bindingKeys: bindingKeys.toSorted(),
    identities,
    knownRoots,
    unavailable: unavailableSessions.size,
    discovered,
    discoveryKeys: [...discovered.keys()].toSorted(),
    candidates: new Set([...knownRoots, ...discovered.keys()]),
    resolveAccount,
    rootIdentity,
  };
}

export function createChannelProjectionDiscovery(api: OpenClawPluginApi) {
  let cached:
    | { source: SourceInventory; discovery: Awaited<ReturnType<typeof buildChannelDiscovery>> }
    | undefined;
  return {
    async read(inventory: ReadInventory, signal: AbortSignal) {
      if (cached?.source === inventory.source) {
        return cached.discovery;
      }
      const discovery = await buildChannelDiscovery(api, inventory, signal);
      inventory.assertCurrent();
      cached = { source: inventory.source, discovery };
      return discovery;
    },
    clear() {
      cached = undefined;
    },
  };
}
