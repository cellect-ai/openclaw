import { randomUUID } from "node:crypto";
import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getMatrixRuntime } from "../../runtime.js";
import type { MatrixSyncIngressHandler } from "../client/file-sync-store.js";
import { isPollEventType } from "../poll-types.js";
import { isMatrixThreadNotCanonicalError } from "../projection-execution.js";
import type { MatrixClient, MatrixRawEvent } from "../sdk.js";
import { getMatrixEventProjection } from "../sdk/event-helpers.js";
import { emitMatrixLog } from "../sdk/logger.js";
import { EventType } from "./types.js";

type MatrixIngressEvent = {
  roomId: string;
  event: MatrixRawEvent;
  historical?: boolean;
};

type MatrixIngressPayload = { version: 1; rawEvent: string };
export type MatrixIngressLifecycle = ChannelIngressMonitorLifecycle;

const MatrixIngressPayloadError = createChannelIngressError("MatrixIngressPayloadError");
const MATRIX_DECRYPT_RETRY_INTERVAL_MS = 3 * 60_000;

function inspectMatrixIngressEvent(raw: MatrixIngressEvent) {
  if (
    !raw ||
    typeof raw.roomId !== "string" ||
    !raw.roomId.trim() ||
    !raw.event ||
    typeof raw.event.event_id !== "string" ||
    !raw.event.event_id.trim()
  ) {
    throw new MatrixIngressPayloadError("Matrix ingress event is missing its room or event ID");
  }
  return { eventId: JSON.stringify([raw.roomId, raw.event.event_id]), laneKey: raw.roomId };
}

export function createMatrixIngressMonitor(params: {
  accountId: string;
  client: Pick<MatrixClient, "hydrateEvents" | "crypto" | "on" | "off">;
  startupMs: number;
  shouldAwaitDecryption: (roomId: string, event: MatrixRawEvent) => Promise<boolean>;
  dispatch: (
    roomId: string,
    event: MatrixRawEvent,
    lifecycle: ChannelIngressMonitorLifecycle,
  ) => Promise<ChannelIngressMonitorDeliveryResult | void>;
  onError?: (error: unknown) => void;
  queue?: ChannelIngressQueue<MatrixIngressPayload>;
}) {
  const diagnosticId = randomUUID();
  let diagnosticCount = 0;
  const observe = (phase: string, facts: Record<string, string | number | boolean> = {}) => {
    if (diagnosticCount >= 64) {
      return;
    }
    diagnosticCount += 1;
    try {
      emitMatrixLog("debug", "MatrixIngress", [
        JSON.stringify({
          monitor: diagnosticId,
          sequence: diagnosticCount,
          phase,
          ...facts,
          exhausted: diagnosticCount === 64,
        }),
      ]);
    } catch {
      // Diagnostics cannot change ingress settlement.
    }
  };
  let queue = params.queue;
  const getQueue = () =>
    (queue ??= getMatrixRuntime().state.openChannelIngressQueue<MatrixIngressPayload>({
      accountId: params.accountId,
    }));
  let lastReceivedAt = 0;
  let initializeOrder: Promise<void> | undefined;
  const pendingDecryptions = new Map<string, { roomId: string; retry: () => Promise<void> }>();
  const deferDecryption = (
    roomId: string,
    event: MatrixRawEvent,
    lifecycle: ChannelIngressMonitorLifecycle,
  ): ChannelIngressMonitorDeliveryResult => {
    lifecycle.onDeferred();
    let settled = false;
    const retry = async () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(retryTimer);
      clearInterval(heartbeatTimer);
      pendingDecryptions.delete(event.event_id);
      lifecycle.abortSignal.removeEventListener("abort", scheduleRetry);
      await lifecycle.onCancelled?.();
      monitor.requestDrain();
    };
    const scheduleRetry = () => {
      void retry().catch((error: unknown) => params.onError?.(error));
    };
    const retryTimer = setTimeout(scheduleRetry, MATRIX_DECRYPT_RETRY_INTERVAL_MS);
    retryTimer.unref?.();
    const heartbeatTimer = lifecycle.deferredHeartbeatIntervalMs
      ? setInterval(() => lifecycle.onDeferredHeartbeat?.(), lifecycle.deferredHeartbeatIntervalMs)
      : undefined;
    heartbeatTimer?.unref?.();
    pendingDecryptions.set(event.event_id, { roomId, retry });
    lifecycle.abortSignal.addEventListener("abort", scheduleRetry, { once: true });
    if (lifecycle.abortSignal.aborted) {
      scheduleRetry();
    }
    return { kind: "deferred" };
  };
  const monitor = createChannelIngressMonitor<
    MatrixIngressEvent,
    MatrixIngressEvent,
    MatrixIngressPayload
  >({
    queue: getQueue,
    inspect: inspectMatrixIngressEvent,
    payload: {
      version: 1,
      serialize: (raw) => raw,
      deserialize: (body) => body,
      encode: ({ body }) => ({ version: 1, rawEvent: JSON.stringify(body) }),
      decode: (payload) => {
        const body = JSON.parse(payload.rawEvent) as MatrixIngressEvent;
        inspectMatrixIngressEvent(body);
        if (
          !isRecord(body.event) ||
          typeof body.event.sender !== "string" ||
          typeof body.event.type !== "string" ||
          typeof body.event.origin_server_ts !== "number" ||
          !isRecord(body.event.content)
        ) {
          throw new MatrixIngressPayloadError("Invalid Matrix durable ingress event");
        }
        return { version: payload.version, body };
      },
      createClaimError: (kind) =>
        new MatrixIngressPayloadError(
          kind === "invalid-version"
            ? "Matrix ingress payload version is unsupported"
            : "Matrix event identity changed after durable admission",
        ),
    },
    deliver: async ({ roomId, event, historical }, lifecycle) => {
      observe("deliver-entered", { historical: historical === true });
      if (historical) {
        observe("historical-skipped");
        return;
      }
      if (event.type === EventType.RoomMessageEncrypted && !params.client.crypto) {
        observe("crypto-unavailable");
        return;
      }
      observe("hydrate-entered");
      const [hydrated] = await params.client.hydrateEvents(roomId, [event]);
      observe("hydrate-returned", { hydrated: Boolean(hydrated) });
      if (
        !hydrated ||
        hydrated.type === EventType.RoomMessageEncrypted ||
        getMatrixEventProjection(hydrated)?.decryptionFailure
      ) {
        if (!(await params.shouldAwaitDecryption(roomId, event))) {
          return;
        }
        return deferDecryption(roomId, event, lifecycle);
      }
      observe("dispatch-entered");
      const result = await params.dispatch(roomId, hydrated, lifecycle);
      observe("dispatch-returned", { outcome: result?.kind ?? "void" });
      return result;
    },
    pollIntervalMs: 1_000,
    retention: "standard",
    waitForDeliveryIdleOnStop: false,
    drain: {
      deferredLaneOccupancy: "release",
      onLog: params.onError,
      resolveNonRetryableFailure: (error) =>
        error instanceof MatrixIngressPayloadError
          ? { reason: "invalid-event", message: error.message }
          : isMatrixThreadNotCanonicalError(error)
            ? { reason: "matrix-thread-not-canonical", message: (error as Error).message }
            : null,
    },
    onError: params.onError,
  });
  const onDecrypted = (roomId: string, event: MatrixRawEvent) => {
    const pending = pendingDecryptions.get(event.event_id);
    if (pending?.roomId === roomId) {
      void pending.retry().catch((error: unknown) => params.onError?.(error));
    }
  };
  params.client.on("room.decrypted_event", onDecrypted);

  const admitSync: MatrixSyncIngressHandler = async (sync, { hasSavedSync, cached }) => {
    const events: MatrixIngressEvent[] = [];
    const rooms = [
      ...Object.entries(sync.rooms?.join ?? {}),
      ...Object.entries(sync.rooms?.leave ?? {}),
    ];
    for (const [roomId, room] of rooms) {
      for (const event of room.timeline?.events ?? []) {
        if (
          !(
            event.type === EventType.RoomMessage ||
            event.type === EventType.RoomMessageEncrypted ||
            event.type === EventType.Location ||
            event.type === EventType.Reaction ||
            isPollEventType(event.type)
          )
        ) {
          continue;
        }
        const historical =
          cached ||
          (!hasSavedSync &&
            ((typeof event.origin_server_ts === "number" &&
              event.origin_server_ts < params.startupMs) ||
              (typeof event.origin_server_ts !== "number" &&
                typeof event.unsigned?.age === "number" &&
                event.unsigned.age > 0)));
        events.push({
          roomId,
          event: { ...event, room_id: roomId },
          ...(historical ? { historical: true } : {}),
        });
      }
    }
    if (events.length === 0) {
      return;
    }
    observe("sync-selected", { count: events.length, hasSavedSync });
    await (initializeOrder ??= (async () => {
      observe("order-load-entered");
      const ingressQueue = getQueue();
      const { pending, claims } = ingressQueue.listUnsettled
        ? await ingressQueue.listUnsettled()
        : {
            pending: await ingressQueue.listPending({ limit: "all" }),
            claims: await ingressQueue.listClaims(),
          };
      observe("order-load-returned", { pending: pending.length, claims: claims.length });
      for (const row of [...pending, ...claims]) {
        lastReceivedAt = Math.max(lastReceivedAt, row.receivedAt);
      }
    })());
    for (const event of events) {
      observe("admit-entered", { historical: event.historical === true });
      const result = await monitor.admit(event, {
        receivedAt: Math.max(Date.now(), lastReceivedAt + 1),
      });
      observe("admit-returned", {
        outcome: result.kind === "durable" ? result.queueResult.kind : result.kind,
      });
      if (result.kind === "durable") {
        const admitted = result.queueResult;
        if (
          admitted.kind === "accepted" ||
          admitted.kind === "pending" ||
          admitted.kind === "claimed"
        ) {
          lastReceivedAt = Math.max(lastReceivedAt, admitted.record.receivedAt);
        }
      }
    }
  };

  return {
    admitSync,
    start: monitor.start,
    stop: async () => {
      params.client.off("room.decrypted_event", onDecrypted);
      await monitor.stop();
    },
    waitForIdle: monitor.waitForIdle,
  };
}
