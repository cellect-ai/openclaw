import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { listSessionKeys } from "openclaw/plugin-sdk/session-store-runtime";
import type { ProjectionInventory, ProjectionInventoryBinding } from "./detached-projection.js";

export const PROJECTION_INVENTORY_TTL_MS = 60_000;
export const MATRIX_PROJECTION_INVENTORY = {
  channelId: "matrix",
  capability: "session-read-projections",
} as const;

const SLACK_PROJECTION_AGENT_IDS = new Set(["cellect-fi-user", "cellect-fi-admin", "cellect-main"]);
type Config = ReturnType<OpenClawPluginApi["runtime"]["config"]["current"]>;

export function configuredSlackProjectionBindings(config: Config) {
  return (config?.bindings ?? []).filter(
    ({ agentId, match }) =>
      SLACK_PROJECTION_AGENT_IDS.has(agentId) &&
      match.channel === "slack" &&
      Boolean(match.accountId && match.accountId !== "*"),
  );
}

export type ProjectionSessionKeys = ReadonlyMap<string, readonly string[]>;
export class ProjectionInventoryChanged extends Error {}

export function createProjectionInventoryCache(api: OpenClawPluginApi) {
  const currentConfig = () => api.runtime.config?.current?.() ?? api.config;
  let config: Config | undefined;
  let epoch = 0;
  let rooms:
    | {
        inventory: ProjectionInventory;
        revision: number | undefined;
        expiresAt: number;
        bindings: ProjectionInventoryBinding[];
      }
    | undefined;
  const sessions = new Map<string, { expiresAt: number; keys: readonly string[] }>();
  let source:
    | {
        bindings: ProjectionInventoryBinding[];
        configured: ReturnType<typeof configuredSlackProjectionBindings>;
        sessionKeys: ProjectionSessionKeys;
      }
    | undefined;

  const invalidate = () => {
    epoch++;
    rooms = undefined;
    source = undefined;
    sessions.clear();
  };

  return {
    invalidate,
    observe() {
      const stopSessions = api.runtime.gateway?.subscribeSessionChanges?.(
        ({ agentId, sessionKey }) => {
          if (SLACK_PROJECTION_AGENT_IDS.has(agentId) && /^agent:[^:]+:slack:/i.test(sessionKey)) {
            epoch++;
            sessions.delete(agentId);
            source = undefined;
          }
        },
      );
      const stopMatrix = api.runtime.channel.runtimeContexts.watch?.({
        ...MATRIX_PROJECTION_INVENTORY,
        onEvent: () => {
          epoch++;
          rooms = undefined;
          source = undefined;
        },
      });
      const stopReaders = api.runtime.channel.runtimeContexts.watch?.({
        channelId: "slack",
        capability: "thread-read-projection",
        onEvent: () => {
          epoch++;
          source = undefined;
        },
      });
      return () => {
        stopSessions?.();
        stopMatrix?.();
        stopReaders?.();
      };
    },
    async read(inventory: ProjectionInventory, signal: AbortSignal) {
      const runtimeConfig = currentConfig();
      if (runtimeConfig !== config) {
        invalidate();
        config = runtimeConfig;
      }
      const version = epoch;
      const revision = inventory.revision?.();
      const isCurrent = () =>
        !signal.aborted &&
        version === epoch &&
        inventory.revision?.() === revision &&
        currentConfig() === runtimeConfig;
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (!isCurrent()) {
          throw new ProjectionInventoryChanged();
        }
      };
      const at = Date.now();
      if (
        !rooms ||
        rooms.inventory !== inventory ||
        rooms.revision !== revision ||
        rooms.expiresAt <= at
      ) {
        const bindings = (await inventory.list()).slice();
        assertCurrent();
        rooms = { inventory, revision, bindings, expiresAt: at + PROJECTION_INVENTORY_TTL_MS };
      }
      const bindings = rooms.bindings;
      const configured = configuredSlackProjectionBindings(runtimeConfig);
      const sessionKeys = new Map<string, readonly string[]>();
      for (const agentId of new Set(configured.map((binding) => binding.agentId))) {
        let cached = sessions.get(agentId);
        if (!cached || cached.expiresAt <= at) {
          const keys = await listSessionKeys({ agentId });
          assertCurrent();
          cached = { keys, expiresAt: at + PROJECTION_INVENTORY_TTL_MS };
          sessions.set(agentId, cached);
        }
        sessionKeys.set(agentId, cached.keys);
      }
      assertCurrent();
      if (
        !source ||
        source.bindings !== bindings ||
        [...sessionKeys].some(([agentId, keys]) => source?.sessionKeys.get(agentId) !== keys)
      ) {
        source = { bindings, configured, sessionKeys };
      }
      return { source, isCurrent, assertCurrent };
    },
  };
}
