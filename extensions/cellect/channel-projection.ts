import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  getSessionEntryAsync,
  sessionDeliveryOrigin,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createChannelProjectionDiscovery } from "./channel-projection-discovery.js";
import {
  projectSlackChannelThread,
  isMissingSlackThread,
  type SlackThreadReader,
} from "./channel-projection-publisher.js";
import { CHANNEL_SESSION } from "./channel-projection-session.js";
import {
  createDetachedProjectionReconciler,
  type ProjectionInventory,
} from "./detached-projection.js";
import {
  createDirectProjectionBacklog,
  isSlackDirectSessionKey,
  markDirectActive,
  noteSlackSocketReconnects,
  reconcileSlackDirectProjections,
} from "./direct-projection.js";
import { createProjectionDriftScheduler, runProjectionDriftPass } from "./projection-drift.js";
import {
  createProjectionInventoryCache,
  MATRIX_PROJECTION_INVENTORY,
  ProjectionInventoryChanged,
} from "./projection-inventory.js";
import {
  createReconcileSchedule,
  createLiveChannelRetryGate,
  type ProjectionMaintenanceLane,
  RECONCILE_BATCH_SIZE,
  RECONCILE_FULL_REFRESH_BUDGET,
  RECONCILE_HISTORY_BATCH_SIZE,
  RECONCILE_IDLE_DELAY_MS,
  takePendingOrRotatingBatch,
  takeSweepBatch,
} from "./reconciliation-batch.js";
import { createReconcileYield } from "./reconciliation-yield.js";

/** Reconstruct work from durable session/binding stores; no timer state is authoritative. */
export function registerSlackProjectionReconciler(
  api: OpenClawPluginApi,
  connection: () => { baseUrl: string; token?: string; fullRefreshesPerTick?: number },
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timerDueAt = 0;
  let controller: AbortController | undefined;
  let stopped = true;
  let running = false;
  let stopObserving: (() => void) | undefined;
  const inventoryCache = createProjectionInventoryCache(api);
  const channelDiscovery = createChannelProjectionDiscovery(api);
  const schedule = createReconcileSchedule();
  const liveChannelRetry = createLiveChannelRetryGate();
  let channelWorkKind: "acl" | "history" = "acl";
  let detachedWorkKind: "acl" | "history" = "acl";
  let lastDriftAt = 0;
  let discoveryCursor = "";
  const bindingSweepSeen = new Set<string>();
  const directSweepSeen = new Set<string>();
  const directBacklog = createDirectProjectionBacklog();
  const outcomes = new Map<string, "created" | "existing" | "skipped" | "error">();
  const drift = createProjectionDriftScheduler();
  let driftReport = { rooms: 0, planned: 0, refreshed: 0, refreshFailed: 0, refreshDeclined: 0 };
  let report = {
    scanned: 0,
    pending: 0,
    created: 0,
    existing: 0,
    skipped: 0,
    error: 0,
    unavailable: 0,
    historyDiscoveryPending: 0,
    historyDiscoveryActionable: 0,
    complete: false,
  };
  let directReport = { scanned: 0, pending: 0, created: 0, existing: 0, skipped: 0, error: 0 };
  let detachedReport = {
    channels: 0,
    pending: 0,
    actionable: 0,
    unavailable: 0,
    error: 0,
    created: 0,
    existing: 0,
    skipped: 0,
  };
  const reconcileDetached = createDetachedProjectionReconciler(
    api,
    projectSlackChannelThread,
    isMissingSlackThread,
  );
  api.registerGatewayMethod(
    "fi.slackProjection.status",
    async ({ respond }) => {
      respond(true, {
        ...report,
        direct: directReport,
        detached: detachedReport,
        drift: { ...driftReport, ...drift.summary() },
      });
    },
    { scope: "operator.admin" },
  );
  const reconcile = async () => {
    const generation = controller;
    if (!generation) {
      return;
    }
    if (running) {
      // A previous generation can still be unwinding its aborted work.
      schedulePass(1_000);
      return;
    }
    running = true;
    const pass = schedule.take();
    const { lane, sessionKey: prioritySessionKey } = pass;
    let handled = false;
    let progressed = false;
    try {
      report = { ...report, complete: false };
      const { fullRefreshesPerTick, ...config } = connection();
      if (!config.token) {
        return;
      }
      const inventory = api.runtime.channel.runtimeContexts.get<ProjectionInventory>(
        MATRIX_PROJECTION_INVENTORY,
      );
      if (!inventory) {
        throw new Error("Matrix projection inventory unavailable");
      }
      const snapshot = await inventoryCache.read(inventory, generation.signal);
      const { bindings, configured: configuredBindings, sessionKeys } = snapshot.source;
      const { assertCurrent, isCurrent } = snapshot;
      const discovery = await channelDiscovery.read(snapshot, generation.signal);
      const { resolveAccount, rootIdentity, knownRoots, candidates, unavailable } = discovery;
      const history =
        lane === "channel"
          ? takePendingOrRotatingBatch(
              discovery.discoveryKeys,
              outcomes,
              discoveryCursor,
              RECONCILE_HISTORY_BATCH_SIZE,
            )
          : undefined;
      const unseenBindingKeys =
        lane === "channel"
          ? discovery.bindingKeys.filter((key) => {
              const identity = discovery.identities.get(key);
              return identity !== undefined && !outcomes.has(identity);
            })
          : [];
      // Once this lane has classified all bindings, let the other recovery
      // lanes drain before rotating completed ACL checks. Transient channel
      // errors are retried on the normal idle cadence after the global
      // backlog settles rather than consuming every fast recovery cycle.
      const bindingSweepKeys =
        unseenBindingKeys.length > 0
          ? unseenBindingKeys
          : detachedReport.actionable > 0 || directReport.pending > 0
            ? []
            : discovery.bindingKeys;
      const priority = prioritySessionKey
        ? bindings.find((binding) => binding.sessionKey === prioritySessionKey)
        : undefined;
      const bindingBatch =
        lane === "channel" && !priority
          ? takeSweepBatch(bindingSweepKeys, bindingSweepSeen, RECONCILE_BATCH_SIZE)
          : new Set<string>();
      const aclKey = bindingBatch.values().next().value;
      const historyKey = history?.batch.values().next().value;
      const aclCandidate = aclKey
        ? bindings.find((binding) => binding.sessionKey === aclKey)
        : undefined;
      const historyCandidate = historyKey ? discovery.discovered.get(historyKey) : undefined;
      // This service has one global maintenance slot.  A previous implementation
      // separately admitted channel ACLs, detached ACLs, direct snapshots, and
      // history discovery, creating a burst despite each local cap.  Live Slack
      // delivery is deliberately outside this scheduler; a wake only gives its
      // own session the next maintenance slot.
      const projects =
        lane !== "channel"
          ? []
          : priority
            ? [priority]
            : channelWorkKind === "acl"
              ? aclCandidate
                ? [aclCandidate]
                : historyCandidate
                  ? [historyCandidate]
                  : []
              : historyCandidate
                ? [historyCandidate]
                : aclCandidate
                  ? [aclCandidate]
                  : [];
      if (history && historyCandidate && projects[0] === historyCandidate) {
        discoveryCursor = history.cursor;
      }
      if (projects.length && !priority) {
        channelWorkKind = channelWorkKind === "acl" ? "history" : "acl";
      }
      // A full-room ACL sweep exhausts Fi's shared provisioning credential before
      // live traffic can authenticate.  The selected item is the durable repair
      // path; an existing live Slack event has its own direct projection hook.
      for (const { sessionKey, roomId } of projects) {
        assertCurrent();
        const [, agentId, channelId] = CHANNEL_SESSION.exec(sessionKey) ?? [];
        if (!agentId || !channelId) {
          continue;
        }
        const entry = await getSessionEntryAsync({
          agentId,
          sessionKey,
          readConsistency: "latest",
        });
        const accountId = resolveAccount(
          agentId,
          channelId,
          sessionKey,
          sessionDeliveryOrigin(entry)?.accountId,
        );
        assertCurrent();
        const identity = accountId && rootIdentity(sessionKey, accountId);
        const wasPending = Boolean(identity && !outcomes.has(identity));
        if (!roomId && entry?.archivedAt !== undefined) {
          if (identity) {
            outcomes.set(identity, "skipped");
            progressed ||= wasPending;
          }
          continue;
        }
        let enteredPublisher = false;
        try {
          const reader =
            entry && accountId
              ? api.runtime.channel.runtimeContexts.get<SlackThreadReader>({
                  channelId: "slack",
                  accountId,
                  capability: "thread-read-projection",
                })
              : undefined;
          const channelScope = await reader?.readChannel(channelId.toUpperCase());
          assertCurrent();
          enteredPublisher = true;
          await projectSlackChannelThread({
            api,
            ...config,
            token: config.token,
            sessionKey,
            accountId: accountId ?? "unavailable",
            unavailable: !entry || !accountId,
            reconcile: Boolean(roomId),
            discover: !roomId,
            projectionRoomId: roomId,
            channelScope,
            // Existing projections receive source content on live delivery.
            // The periodic repair path only needs to reconcile current
            // readers, so it must not re-read and re-upload an entire Slack
            // thread for every bound room (the drift pass refreshes drift).
            // A wake is a retry of live delivery, so repair its content too.
            membershipOnly: Boolean(roomId) && !priority,
            refresh: Boolean(priority),
            assertCurrent,
            onResult: (status) => {
              if (identity) {
                progressed ||= wasPending;
                outcomes.set(identity, status);
              }
            },
            signal: AbortSignal.any([generation.signal, AbortSignal.timeout(90_000)]),
          });
          if (priority) {
            liveChannelRetry.succeeded(sessionKey);
          }
        } catch (error) {
          if (error instanceof ProjectionInventoryChanged || generation.signal.aborted) {
            throw error;
          }
          const missing = isMissingSlackThread(error);
          if (priority && !missing) {
            schedule.requeue(pass);
          }
          if (identity) {
            // A deleted Slack root is terminal for this durable source. Keep
            // the session available for explicit operator archival, but do
            // not spend a maintenance slot retrying it forever. A restart
            // probes once again, so restoring the Slack source self-heals.
            outcomes.set(identity, missing ? "skipped" : "error");
            progressed ||= wasPending && missing;
          }
          if (roomId && !enteredPublisher) {
            let acknowledged = false;
            await projectSlackChannelThread({
              api,
              ...config,
              token: config.token,
              sessionKey,
              accountId: accountId ?? "unavailable",
              unavailable: true,
              reconcile: true,
              projectionRoomId: roomId,
              assertCurrent,
              onResult: () => {
                acknowledged = true;
              },
              signal: AbortSignal.any([generation.signal, AbortSignal.timeout(70_000)]),
            }).catch((revocationError: unknown) => {
              if (
                revocationError instanceof ProjectionInventoryChanged ||
                generation.signal.aborted
              ) {
                throw revocationError;
              }
              // The publisher rethrows the source failure even after Fi acknowledges the revoke.
              if (!acknowledged) {
                api.logger.warn(
                  `fi-user: failed to revoke unavailable projection session=${sessionKey}`,
                );
              }
            });
            progressed ||= wasPending && acknowledged;
          }
          const detail =
            error instanceof Error
              ? error.message
                  .replace(/xox[baprs]-\S+/g, "[redacted]")
                  .replace(/\s+/g, " ")
                  .slice(0, 200)
              : "unknown error";
          api.logger.warn(
            `fi-user: Slack reconciliation account=${accountId} session=${sessionKey}: ${detail}`,
          );
        }
      }
      const checkpoint = createReconcileYield(generation.signal);
      for (const identity of outcomes.keys()) {
        if (!candidates.has(identity)) {
          outcomes.delete(identity);
        }
      }
      const counts = { created: 0, existing: 0, skipped: 0, error: 0 };
      let pending = unavailable;
      for (const identity of candidates) {
        const pause = checkpoint();
        if (pause) {
          await pause;
        }
        const outcome = outcomes.get(identity);
        if (outcome) {
          counts[outcome]++;
        } else {
          pending++;
        }
      }
      if (lane === "direct") {
        noteSlackSocketReconnects(api, configuredBindings, directBacklog);
      }
      if (lane === "detached") {
        const { progressed: advanced, ...nextReport } = await reconcileDetached.reconcile(
          { ...config, token: config.token },
          bindings,
          generation.signal,
          knownRoots,
          {
            sessionKeys,
            assertCurrent,
            maxExistingRooms: detachedWorkKind === "acl" ? RECONCILE_BATCH_SIZE : 0,
            allowDiscovery: detachedWorkKind === "history",
          },
        );
        progressed ||= advanced;
        detachedReport = nextReport;
        detachedWorkKind = detachedWorkKind === "acl" ? "history" : "acl";
      } else if (lane === "direct") {
        const directPrioritySessionKey = prioritySessionKey;
        const { progressed: advanced, ...nextReport } = await reconcileSlackDirectProjections(
          api,
          { ...config, token: config.token },
          bindings,
          generation.signal,
          directSweepSeen,
          RECONCILE_HISTORY_BATCH_SIZE,
          directPrioritySessionKey,
          directBacklog,
          { sessionKeys, assertCurrent },
        );
        progressed ||= advanced;
        directReport = nextReport;
      }
      handled = true;
      // During a historical drain, passes run every second. Keep the expensive
      // all-room drift inventory on its normal minute cadence; live activity
      // still enters through its immediate hook above.
      if (
        isCurrent() &&
        (lastDriftAt === 0 || Date.now() - lastDriftAt >= RECONCILE_IDLE_DELAY_MS)
      ) {
        driftReport =
          (await runProjectionDriftPass({
            api,
            drift,
            inventory,
            bindings,
            budget: fullRefreshesPerTick ?? RECONCILE_FULL_REFRESH_BUDGET,
            configured: configuredBindings,
            active: isCurrent,
            channelAccount: async (agentId, channelId, sessionKey) => {
              const entry = await getSessionEntryAsync({
                agentId,
                sessionKey,
                readConsistency: "latest",
              });
              const stored = sessionDeliveryOrigin(entry)?.accountId;
              return entry && resolveAccount(agentId, channelId, sessionKey, stored);
            },
            publish: (params) =>
              projectSlackChannelThread({
                ...params,
                ...config,
                token: config.token ?? "",
                assertCurrent,
                signal: AbortSignal.any([generation.signal, AbortSignal.timeout(90_000)]),
              }),
          })) ?? driftReport;
        lastDriftAt = Date.now();
      }
      report = {
        scanned: candidates.size,
        pending,
        ...counts,
        unavailable,
        historyDiscoveryPending: detachedReport.pending,
        historyDiscoveryActionable: detachedReport.actionable,
        complete:
          pending === 0 &&
          counts.error === 0 &&
          unavailable === 0 &&
          directReport.error === 0 &&
          detachedReport.pending === 0 &&
          detachedReport.error === 0 &&
          detachedReport.unavailable === 0,
      };
      api.logger.info(
        `fi-user: Slack discovery ${JSON.stringify({ ...report, drift: { ...driftReport, ...drift.summary() } })}`,
      );
    } catch (error) {
      if (!handled && !generation.signal.aborted) {
        schedule.requeue(pass);
      }
      if (generation.signal.aborted || error instanceof ProjectionInventoryChanged) {
        return;
      }
      report = { ...report, complete: false, error: report.error + 1 };
      const detail =
        error instanceof Error
          ? error.message
              .replace(/xox[baprs]-\S+/g, "[redacted]")
              .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
              .replace(/\s+/g, " ")
              .slice(0, 240)
          : "unknown error";
      api.logger.warn(`fi-user: Slack projection reconciliation scan failed: ${detail}`);
    } finally {
      running = false;
      if (!stopped && controller === generation) {
        // Only new work earns the backlog cadence. Rescans, failed-source
        // retries and DM rotation are maintenance on the idle cadence;
        // `historyDiscoveryPending` still reports them.
        const actionablePending =
          report.pending > report.unavailable ||
          report.historyDiscoveryActionable > 0 ||
          directReport.pending > 0;
        schedulePass(schedule.finish(pass, actionablePending, progressed));
      }
    }
  };
  const schedulePass = (delay: number) => {
    const dueAt = Date.now() + delay;
    if (timer && timerDueAt <= dueAt) {
      return;
    }
    clearTimeout(timer);
    timerDueAt = dueAt;
    timer = setTimeout(() => {
      timer = undefined;
      void reconcile();
    }, delay);
    timer.unref();
  };
  api.registerService({
    id: "fi-slack-projection-reconciler",
    start() {
      if (!stopped) {
        return;
      }
      stopped = false;
      // Timer/cursor state is deliberately transient. A fresh service start
      // begins at the channel lane so a durable room never waits behind a
      // stale detached/direct cursor from the prior gateway generation.
      schedule.reset(5_000);
      liveChannelRetry.reset();
      channelWorkKind = "acl";
      detachedWorkKind = "acl";
      lastDriftAt = 0;
      bindingSweepSeen.clear();
      directSweepSeen.clear();
      directBacklog.reconciled.clear();
      directBacklog.failed.clear();
      inventoryCache.invalidate();
      channelDiscovery.clear();
      stopObserving = inventoryCache.observe();
      reconcileDetached.resetBackoff();
      controller = new AbortController();
      schedulePass(5_000);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
      stopObserving?.();
      stopObserving = undefined;
      inventoryCache.invalidate();
      channelDiscovery.clear();
      controller?.abort();
      controller = undefined;
    },
  });
  const reconciler = {
    /** Slack or Matrix activity: plan the matching rooms ahead of the rotation. */
    noteActivity: (key: string | undefined) => drift.noteActivity(key),
    wake: (sessionKey: string, lane: ProjectionMaintenanceLane = "channel") => {
      if (lane === "direct" && !isSlackDirectSessionKey(sessionKey)) {
        return;
      }
      if (lane === "direct") {
        markDirectActive(directBacklog, sessionKey);
      } else {
        reconcileDetached.invalidate(sessionKey);
      }
      inventoryCache.invalidate();
      schedule.wake(sessionKey, lane);
      if (stopped || running) {
        return;
      }
      schedulePass(1_000);
    },
  };
  return {
    ...reconciler,
    channelProjectionSucceeded: (sessionKey: string) => liveChannelRetry.succeeded(sessionKey),
    retryChannelProjection: (sessionKey: string) => {
      if (CHANNEL_SESSION.test(sessionKey) && liveChannelRetry.admit(sessionKey)) {
        reconciler.wake(sessionKey);
      }
    },
  };
}
