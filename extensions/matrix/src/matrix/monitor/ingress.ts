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
  client: Pick<MatrixClient, "hydrateEvents" | "crypto">;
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
        // The existing event listener explains how to enable encryption.
        return;
      }
      // Persist ciphertext before the sync cursor, then decrypt from local SDK
      // state on every attempt so a late room key can recover a queued message.
      observe("hydrate-entered");
      const [hydrated] = await params.client.hydrateEvents(roomId, [event]);
      observe("hydrate-returned", { hydrated: Boolean(hydrated) });
      if (
        !hydrated ||
        hydrated.type === EventType.RoomMessageEncrypted ||
        getMatrixEventProjection(hydrated)?.decryptionFailure
      ) {
        // A rejected sender must not hold the room's ordered lane while waiting
        // for a key. Admission uses the readable room and sender envelope.
        if (!(await params.shouldAwaitDecryption(roomId, event))) {
          return;
        }
        throw new Error("Matrix ingress event is waiting for decryption");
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
        // Persist first-login exclusions too, so cached sync cannot revive them
        // after a restart. The shared drain records their intentional non-delivery.
        // Cached sync was admitted before its cursor was saved; replaying it only
        // finds existing rows, or revives events whose replay guard has expired.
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
    // Sync-store callbacks are serialized. Matrix IDs do not encode order, so
    // continue the queued receipt order instead of tying a whole batch on time.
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
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
