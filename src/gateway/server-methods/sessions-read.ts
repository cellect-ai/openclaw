// Read-only session queries.
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type SessionsListParams,
  validateSessionsListParams,
  validateSessionsPreviewParams,
  validateSessionsResolveParams,
  validateSessionsSearchParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  resolveExistingAgentSessionStoreTargetsSync,
  resolveSessionStorePathCore,
} from "../../config/sessions.js";
import {
  listSessionEntriesReadOnly,
  withSessionEntryReadOnlyScope,
} from "../../config/sessions/session-accessor.js";
import { SessionTranscriptColdError } from "../../config/sessions/session-cold-storage-state.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { isUnauthorizedRawMatrixBrowserSession } from "../matrix-browser-session-authorization.js";
import { hasOperatorBoundary } from "../operator-role-policy.js";
import { resolveRequestedSessionAgentId as resolveRequestedGlobalAgentId } from "../session-request-agent.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import {
  canAccessIncognitoSession,
  createSessionListEntryFilter,
  isGatewayAdmin,
  resolveSessionSharingTarget,
} from "../session-sharing.js";
import { resolveSessionStoreAgentId } from "../session-store-key.js";
import { readSessionPreviewItemsFromTranscript } from "../session-transcript-preview.js";
import type { GatewaySessionStoreDiscoveryCache } from "../session-utils-store-lookup.js";
import {
  listProjectedSessions,
  resolveCanonicalSessionEntryFromStoreKeys,
  resolveGatewaySessionStoreTargetWithStore,
  type SessionsPreviewEntry,
  type SessionsPreviewResult,
} from "../session-utils.js";
import { resolveSessionKeyFromResolveParams } from "../sessions-resolve.js";
import { isWebchatSessionAllowed } from "../webchat-agent-authorization.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { withSessionListDiagnostics } from "./sessions-list-diagnostics.js";
import { sessionMaintenanceHandlers } from "./sessions-maintenance.js";
import { sessionByKeyReadHandlers } from "./sessions-read-by-key.js";
import { resolveSessionSearchScope } from "./sessions-search-scope.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const sessionReadHandlers: GatewayRequestHandlers = {
  "sessions.search": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateSessionsSearchParams, "sessions.search", respond)) {
      return;
    }
    const query = params.query.trim();
    if (!query) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "query must not be empty"));
      return;
    }
    const cfg = context.getRuntimeConfig();
    const scope = resolveSessionSearchScope(cfg, params);
    if (!scope.ok) {
      respond(false, undefined, scope.error);
      return;
    }
    const { agentId, configured, requestedAgentId, sessionKeys } = scope;
    const restrictIncognito =
      Boolean(gatewayClientSessionCreator(client)) && !isGatewayAdmin(client);
    const roleVisibilityFilter = hasOperatorBoundary(client, cfg)
      ? createSessionListEntryFilter({ client, cfg })
      : undefined;
    const restrictVisibility = restrictIncognito || Boolean(roleVisibilityFilter);
    const targetDiscoveryCache: GatewaySessionStoreDiscoveryCache = new Map();
    const canSearchSessionKey = (sessionKey: string) => {
      if (
        isUnauthorizedRawMatrixBrowserSession({
          cfg,
          clientInfo: client?.connect?.client,
          pairedClientId: client?.pairedClientId,
          sessionKey,
          authorizedByBinding: false,
        })
      ) {
        return false;
      }
      if (
        isIncognitoSessionKey(sessionKey) &&
        !canAccessIncognitoSession({ cfg, client: client ?? null, sessionKey, agentId })
      ) {
        return false;
      }
      if (!roleVisibilityFilter) {
        return true;
      }
      const target = resolveSessionSharingTarget({
        cfg,
        sessionKey,
        agentId,
        targetDiscoveryCache,
      });
      return Boolean(target && roleVisibilityFilter(target.storeKey, target.entry));
    };
    if (requestedAgentId && !params.sessionKeys && configured) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "agentId requires sessionKeys"),
      );
      return;
    }
    const scopedSessionKeys = (
      configured
        ? sessionKeys
        : sessionKeys?.filter((sessionKey) => {
            const sessionAgentId =
              requestedAgentId && (sessionKey === "global" || sessionKey === "unknown")
                ? requestedAgentId
                : resolveSessionStoreAgentId(cfg, sessionKey);
            return sessionAgentId === agentId;
          })
    )?.filter(canSearchSessionKey);
    const searchTargets = configured
      ? [{ agentId, storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }) }]
      : resolveExistingAgentSessionStoreTargetsSync(cfg, agentId);
    if (!configured && (searchTargets.length === 0 || scopedSessionKeys?.length === 0)) {
      respond(true, { results: [] }, undefined);
      return;
    }
    try {
      let archivedTranscriptsExcluded = 0;
      const targetResults = searchTargets.flatMap((target) => {
        const targetSessionKeys =
          scopedSessionKeys ??
          (restrictVisibility
            ? withSessionEntryReadOnlyScope(target, () =>
                listSessionEntriesReadOnly({
                  agentId: target.agentId,
                  storePath: target.storePath,
                  projection: "list",
                  clone: false,
                })
                  .map((entry) => entry.sessionKey)
                  .filter((sessionKey) => {
                    // A shared physical store can include rows owned by another agent.
                    const parsed = parseAgentSessionKey(sessionKey);
                    if (parsed && normalizeAgentId(parsed.agentId) !== agentId) {
                      return false;
                    }
                    return canSearchSessionKey(sessionKey);
                  }),
              )
            : undefined);
        if (targetSessionKeys?.length === 0) {
          return [];
        }
        const result = searchSessionTranscripts({
          ...target,
          query,
          // Over-fetch retired multi-store searches so deduplication can still fill the caller's
          // requested page when the same transcript was copied during a store migration.
          limit: configured ? params.limit : 25,
          ...(targetSessionKeys ? { sessionKeys: targetSessionKeys } : {}),
        });
        archivedTranscriptsExcluded += result.archivedTranscriptsExcluded ?? 0;
        return [result];
      });
      const limit = params.limit ?? 10;
      const sortedHits = targetResults
        .flatMap((result) => result.hits)
        .toSorted(
          (left, right) =>
            right.score - left.score ||
            right.timestamp - left.timestamp ||
            left.messageId.localeCompare(right.messageId),
        );
      const seenHits = new Set<string>();
      const hits = sortedHits.filter((hit) => {
        const identity = `${hit.sessionKey}\u0000${hit.sessionId}\u0000${hit.messageId}`;
        if (seenHits.has(identity)) {
          return false;
        }
        seenHits.add(identity);
        return true;
      });
      respond(true, {
        results: hits.slice(0, limit),
        ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
        ...(targetResults.some((result) => result.indexing) ? { indexing: true } : {}),
        ...(targetResults.some((result) => result.truncated) || hits.length > limit
          ? { truncated: true }
          : {}),
      });
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)));
    }
  },
  "sessions.list": withSessionListDiagnostics(async (args, diagnostics) => {
    const { params, respond, client, context } = args;
    if (!assertValidParams(params, validateSessionsListParams, "sessions.list", respond)) {
      return;
    }
    const projection = getSessionRowProjection(context);
    if (!projection) {
      throw new Error("Session projection is unavailable before Gateway startup completes");
    }
    await listProjectedSessions({
      projection,
      opts: params as SessionsListParams,
/*
    const p = params as SessionsListParams;
    const cfg = context.getRuntimeConfig();
    const configuredAgentsOnly = p.configuredAgentsOnly === true;
    const identityId = gatewayClientSessionCreator(client)?.id;
    const preparedModelCatalogByAgent = await measureDiagnosticsTimelineSpan(
      "gateway.sessions.list.model_catalog",
      async () => {
        // Scoped listings use exactly the requested agent's completed catalog.
        // Unscoped listings must not apply one agent's catalog to rows owned by
        // another agent; resolve each configured agent's completed snapshot
        // (read-only, never starts discovery) so row projections stay
        // owner-scoped while cache reuse stays fenced per agent.
        const catalogByAgent = new Map<
          string,
          Awaited<ReturnType<typeof readPreparedServerMethodModelCatalog>>
        >();
        const agentIds = p.agentId ? [normalizeAgentId(p.agentId)] : listAgentIds(cfg);
        for (const agentId of agentIds) {
          catalogByAgent.set(
            agentId,
            await readPreparedServerMethodModelCatalog(context, { agentId }),
          );
        }
        return catalogByAgent;
      },
      {
        config: cfg,
        phase: "sessions.list",
      },
    );
    const run = () =>
      measureDiagnosticsTimelineSpan(
        "gateway.sessions.list",
        async function listVisibleSessions(
          options: {
            allowFullReload?: boolean;
            excludedKeys?: ReadonlySet<string>;
            loaded?: ReturnType<typeof loadCombinedSessionStoreForGatewayCore> & {
              modelCatalogByAgent: Map<
                string,
                Awaited<ReturnType<typeof readPreparedServerMethodModelCatalog>>
              >;
            };
            rowRepairAttempted?: boolean;
          } = {},
        ): Promise<Awaited<ReturnType<typeof listSessionsFromStoreAsync>>> {
          let loaded = options.loaded;
          if (!loaded) {
            const loadedStore = measureDiagnosticsTimelineSpanSync(
              "gateway.sessions.list.store_load",
              () =>
                loadCombinedSessionStoreForGatewayCore(cfg, {
                  agentId: p.agentId,
                  configuredAgentsOnly,
                  projection: "list",
                }),
              {
                config: cfg,
                phase: "sessions.list",
                attributes: {
                  agentId: p.agentId ?? null,
                  configuredAgentsOnly,
                },
              },
            );
            loaded = { ...loadedStore, modelCatalogByAgent: preparedModelCatalogByAgent };
          }
          const { durableStorePath, durableTargets, modelCatalogByAgent, storePath } = loaded;
          const visibilityFilter = prepareSessionSharing({ client, cfg }).entryFilter;
          const entryFilter = (key: string, entry: SessionEntry) =>
            !options.excludedKeys?.has(key) &&
            isWebchatSessionAllowed({ cfg, client, sessionKey: key }) &&
            !isUnauthorizedRawMatrixBrowserSession({
              cfg,
              clientInfo: client?.connect?.client,
              pairedClientId: client?.pairedClientId,
              sessionKey: key,
              authorizedByBinding: false,
            }) &&
            (visibilityFilter?.(key, entry) ?? true);
          const result = await measureDiagnosticsTimelineSpan(
            "gateway.sessions.list.rows",
            () =>
              listSessionsFromStoreAsync({
                cfg,
                durableStorePath,
                entryFilter,
                storePath,
                store: loaded.store,
                modelCatalog: modelCatalogByAgent,
                opts: p,
                ...(p.involvingMe === true && identityId ? { involvingActorId: identityId } : {}),
                ...(p.ownerFirst === true && identityId ? { ownerFirstActorId: identityId } : {}),
              }),
            {
              config: cfg,
              phase: "sessions.list",
            },
          );
          const { sharingTargets, membershipKeys } = await measureDiagnosticsTimelineSpan(
            "gateway.sessions.list.sharing",
            () => {
              // One cache for the whole listing: sharing resolution otherwise
              // materialized every entry of a candidate store once per row.
              const sharingStoreCache: GatewaySessionStoreCache = new Map();
              const targetDiscoveryCache = createGatewaySessionStoreDiscoveryCache({
                cfg,
                targets: durableTargets,
                agentIds: result.sessions.map((session) =>
                  session.key === "global" && p.agentId
                    ? p.agentId
                    : resolveSessionStoreAgentId(cfg, session.key),
                ),
              });
              const resolvedSharingTargets = result.sessions.map((session) =>
                resolveSessionSharingTarget({
                  cfg,
                  projection: "list",
                  sessionKey: session.key,
                  storeCache: sharingStoreCache,
                  targetDiscoveryCache,
                  ...(session.key === "global" && p.agentId ? { agentId: p.agentId } : {}),
                }),
              );
              const resolvedMembershipKeys = new Set<string>();
              if (identityId && !isGatewayAdmin(client)) {
                const groups = new Map<
                  string,
                  {
                    agentId: string;
                    sessionKeys: string[];
                    storePath: string;
                  }
                >();
                for (const target of resolvedSharingTargets) {
                  if (!target) {
                    continue;
                  }
                  const groupKey = `${target.agentId}\0${target.storePath}`;
                  const group = groups.get(groupKey) ?? {
                    agentId: target.agentId,
                    sessionKeys: [],
                    storePath: target.storePath,
                  };
                  group.sessionKeys.push(target.storeKey);
                  groups.set(groupKey, group);
                }
                for (const group of groups.values()) {
                  const firstSessionKey = group.sessionKeys[0];
                  if (!firstSessionKey) {
                    continue;
                  }
                  for (const sessionKey of listSessionMembershipKeys(
                    {
                      agentId: group.agentId,
                      sessionKey: firstSessionKey,
                      storePath: group.storePath,
                    },
                    group.sessionKeys,
                    identityId,
                  )) {
                    resolvedMembershipKeys.add(
                      `${group.agentId}\0${group.storePath}\0${sessionKey}`,
                    );
                  }
                }
              }
              return {
                sharingTargets: resolvedSharingTargets,
                membershipKeys: resolvedMembershipKeys,
              };
            },
            {
              config: cfg,
              phase: "sessions.list",
              attributes: {
                sessions: result.sessions.length,
              },
            },
          );
          const projectPlacement = createSessionPlacementBatchProjector(context, result.sessions);
          const trackedActiveRuns = collectTrackedActiveSessionRuns(context);
          const projectedAgentRunIndex = buildProjectedAgentRunIndex();
          // Row building and sharing resolution yielded; publication owns fresh caller facts.
          const sharing = prepareSessionSharing({ client, cfg });
          const sessions = measureDiagnosticsTimelineSpanSync(
            "gateway.sessions.list.active_run_flags",
            () => {
              return result.sessions.map((session, index) => {
                const sharingTarget = sharingTargets[index];
                const visibility = sharingTarget
                  ? resolveSessionVisibility(sharingTarget.entry)
                  : "shared";
                const activeRunState = resolveVisibleActiveSessionRunState({
                  context,
                  requestedKey: session.key,
                  canonicalKey: session.key,
                  sessionId: session.sessionId,
                  agentId: session.agentId,
                  defaultAgentId: tryResolveSessionCompatibilityOwnerAgentId(cfg, session.key),
                  trackedActiveRuns,
                  projectedAgentRunIndex,
                });
                return Object.assign({}, session, {
                  visibility,
                  ...(sharingTarget
                    ? {
                        sharingRole: sharing.roleForTarget(
                          sharingTarget,
                          membershipKeys.has(
                            `${sharingTarget.agentId}\0${sharingTarget.storePath}\0${sharingTarget.storeKey}`,
                          ),
                        ),
                      }
                    : {}),
                  hasActiveRun: activeRunState.active,
                  ...(activeRunState.active
                    ? { status: activeRunState.status ?? ("running" as const) }
                    : {}),
                  ...projectPlacement(session.sessionId),
                  ...(activeRunState.runIds !== undefined
                    ? { activeRunIds: activeRunState.runIds }
                    : {}),
                });
              });
            },
            {
              config: cfg,
              phase: "sessions.list",
              attributes: {
                sessions: result.sessions.length,
              },
            },
          );
          // Reapply the canonical policy to freshly resolved rows after awaits:
          // visibility, ownership, membership, and operator roles may all drift.
          const currentVisibilityFilter = sharing.entryFilter;
          const visibleSessions = currentVisibilityFilter
            ? sessions.filter((_, index) => {
                const target = sharingTargets[index];
                return target ? currentVisibilityFilter(target.storeKey, target.entry) : false;
              })
            : sessions;
          if (visibleSessions.length !== sessions.length) {
            const visibleKeys = new Set(visibleSessions.map((session) => session.key));
            const excludedKeys = new Set(options.excludedKeys);
            for (const session of sessions) {
              if (!visibleKeys.has(session.key)) {
                excludedKeys.add(session.key);
              }
            }
            if (!options.rowRepairAttempted) {
              // Excluding only freshly rejected rows refills this page from the already-loaded
              // store, preserving cursor continuity without multiplying catalog/store work.
              return await listVisibleSessions({
                ...options,
                excludedKeys,
                loaded,
                rowRepairAttempted: true,
              });
            }
            if (options.allowFullReload !== false) {
              // A second visibility drift means the loaded snapshot cannot restore a coherent
              // page. One full reload is the last resort; repeated drift below fails closed.
              return await listVisibleSessions({ allowFullReload: false });
            }
            return { ...result, count: visibleSessions.length, sessions: visibleSessions };
          }
          return { ...result, sessions: visibleSessions };
        },
        {
          config: cfg,
          phase: "sessions.list",
          attributes: {
            agentId: p.agentId ?? null,
            configuredAgentsOnly,
          },
        },
      );
    await respondWithCachedSessionList({
      client,
      config: cfg,
*/
      context,
      client,
      diagnostics,
      onResult: (result) => respond(true, result),
    });
  }),
  "sessions.preview": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateSessionsPreviewParams, "sessions.preview", respond)) {
      return;
    }
    const keys = (Array.isArray(params.keys) ? params.keys : [])
      .map((key) => normalizeOptionalString(key ?? ""))
      .filter((key): key is string => Boolean(key))
      .slice(0, 64);
    const limit = params.limit ?? 12;
    const maxChars = params.maxChars ?? 240;

    if (keys.length === 0) {
      respond(true, { ts: Date.now(), previews: [] } satisfies SessionsPreviewResult, undefined);
      return;
    }

    const cfg = context.getRuntimeConfig();
    const roleVisibilityFilter = hasOperatorBoundary(client, cfg)
      ? createSessionListEntryFilter({ client, cfg })
      : undefined;
    const previews: SessionsPreviewEntry[] = [];

    for (const key of keys) {
      if (previews.length > 0) {
        await yieldToEventLoop();
      }
      const requestedAgent = resolveRequestedGlobalAgentId(cfg, key);
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      try {
        // Each preview resumes after a yield; read its canonical row from the current store.
        const target = resolveGatewaySessionStoreTargetWithStore({
          cfg,
          key,
          agentId: requestedAgent.agentId,
          exactRead: true,
          readOnly: true,
          projection: "list",
        });
        if (
          isUnauthorizedRawMatrixBrowserSession({
            cfg,
            clientInfo: client?.connect?.client,
            pairedClientId: client?.pairedClientId,
            sessionKey: target.canonicalKey,
            authorizedByBinding: false,
          })
        ) {
          previews.push({ key, status: "missing", items: [] });
          continue;
        }
        const entry = resolveCanonicalSessionEntryFromStoreKeys(target.store, target.storeKeys);
/*
        // Fixed stores share a legacy path but resolve to owner-specific SQLite databases. Keep
        // synthetic misses from poisoning another agent's real store entry in this batch.
        const storeCacheKey = `${cachedStoreTarget.agentId}\u0000${cachedStoreTarget.storePath}`;
        const store = storeCache.get(storeCacheKey) ?? cachedStoreTarget.store;
        storeCache.set(storeCacheKey, store);
        const target = resolveGatewaySessionStoreTarget({
          cfg,
          key,
          agentId: requestedAgent.agentId,
          store,
        });
        if (
          !isWebchatSessionAllowed({ cfg, client, sessionKey: target.canonicalKey }) ||
          isUnauthorizedRawMatrixBrowserSession({
            cfg,
            clientInfo: client?.connect?.client,
            pairedClientId: client?.pairedClientId,
            sessionKey: target.canonicalKey,
            authorizedByBinding: false,
          })
        ) {
          previews.push({ key, status: "missing", items: [] });
          continue;
        }
        const entry = resolveCanonicalSessionEntryFromStoreKeys(store, target.storeKeys);
*/
        if (!entry?.sessionId || roleVisibilityFilter?.(target.canonicalKey, entry) === false) {
          previews.push({ key, status: "missing", items: [] });
          continue;
        }
        const items = readSessionPreviewItemsFromTranscript(
          {
            agentId: target.agentId,
            sessionEntry: entry,
            sessionId: entry.sessionId,
            sessionKey: target.canonicalKey,
            storePath: target.storePath,
          },
          limit,
          maxChars,
        );
        previews.push({ key, status: items.length > 0 ? "ok" : "empty", items });
      } catch (error) {
        previews.push({
          key,
          status: error instanceof SessionTranscriptColdError ? "cold" : "error",
          items: [],
        });
      }
    }

    respond(true, { ts: Date.now(), previews } satisfies SessionsPreviewResult, undefined);
  },
/*
  "sessions.describe": ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateSessionsDescribeParams, "sessions.describe", respond)) {
      return;
    }
    const key = requireSessionKey(params.key, respond);
    if (!key) {
      return;
    }
    const cfg = context.getRuntimeConfig();
    const requestedAgent = resolveRequestedGlobalAgentId(cfg, key);
    if (!requestedAgent.ok) {
      respond(false, undefined, requestedAgent.error);
      return;
    }
    const { target, storePath, store, entry } = loadSessionEntriesForTarget({
      key,
      cfg,
      ...(requestedAgent.agentId ? { agentId: requestedAgent.agentId } : {}),
    });
    if (
      !isWebchatSessionAllowed({ cfg, client, sessionKey: target.canonicalKey }) ||
      isUnauthorizedRawMatrixBrowserSession({
        cfg,
        clientInfo: client?.connect?.client,
        pairedClientId: client?.pairedClientId,
        sessionKey: target.canonicalKey,
        authorizedByBinding: false,
      })
    ) {
      respond(true, { session: null }, undefined);
      return;
    }
    if (!entry) {
      respond(true, { session: null }, undefined);
      return;
    }
    const row = buildGatewaySessionRow({
      cfg,
      storePath,
      store,
      key: target.canonicalKey,
      entry,
      includeDerivedTitles: params.includeDerivedTitles,
      includeLastMessage: params.includeLastMessage,
      transcriptUsageMaxBytes: 64 * 1024,
    });
    respond(true, { session: { ...row, ...readSessionPlacementFields(context, row.sessionId) } });
  },
*/
  "sessions.resolve": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateSessionsResolveParams, "sessions.resolve", respond)) {
      return;
    }
    const projection = getSessionRowProjection(context);
    if (!projection) {
      throw new Error("Session projection is unavailable before Gateway startup completes");
    }
    const resolved = await resolveSessionKeyFromResolveParams({
      cfg: context.getRuntimeConfig(),
      projection,
      client,
      p: params,
    });
    if (!resolved.ok) {
      respond(false, undefined, resolved.error);
      return;
    }
    if ("missing" in resolved) {
      respond(true, { ok: false }, undefined);
      return;
    }
    if ("ambiguous" in resolved) {
      respond(true, { ok: false, candidates: resolved.candidates }, undefined);
      return;
    }
    respond(true, resolved, undefined);
  },
  ...sessionByKeyReadHandlers,
  ...sessionMaintenanceHandlers,
/*
  "sessions.get": async ({ params, respond, context, client }) => {
    const p = params as {
      key?: unknown;
      sessionKey?: unknown;
      limit?: unknown;
      agentId?: unknown;
    };
    const key = requireSessionKey(p.key ?? p.sessionKey, respond);
    if (!key) {
      return;
    }
    const limit =
      typeof p.limit === "number" && Number.isFinite(p.limit)
        ? Math.max(1, Math.floor(p.limit))
        : 200;

    const cfg = context.getRuntimeConfig();
    const requestedAgent = resolveRequestedGlobalAgentId(
      cfg,
      key,
      normalizeOptionalString(p.agentId),
    );
    if (!requestedAgent.ok) {
      respond(false, undefined, requestedAgent.error);
      return;
    }
    const { target, storePath, entry } = loadSessionEntriesForTarget({
      key,
      cfg,
      agentId: requestedAgent.agentId,
    });
    if (
      !isWebchatSessionAllowed({ cfg, client, sessionKey: target.canonicalKey }) ||
      isUnauthorizedRawMatrixBrowserSession({
        cfg,
        clientInfo: client?.connect?.client,
        pairedClientId: client?.pairedClientId,
        sessionKey: target.canonicalKey,
        authorizedByBinding: false,
      })
    ) {
      respond(true, { messages: [] }, undefined);
      return;
    }
    if (!entry?.sessionId) {
      respond(true, { messages: [] }, undefined);
      return;
    }
    const { messages } = await readRecentSessionMessagesWithStatsAsync(
      {
        agentId: requestedAgent.agentId,
        sessionEntry: entry,
        sessionId: entry.sessionId,
        sessionKey: key,
        storePath,
      },
      {
        maxMessages: limit,
        maxLines: limit * 20 + 20,
        allowResetArchiveFallback: true,
      },
    );
    respond(true, { messages }, undefined);
  },
*/
};

export const sessionsListHandler = sessionReadHandlers["sessions.list"]!;
