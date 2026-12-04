import {
  ARRIVAL_TTL_MS,
  remember,
  type Arrivals,
  type Proof,
  type Run,
} from "./admin-delegation.shared.js";

/** Effective senders observed for a session, combining permanent and unclaimed event arrivals. */
export function effectiveArrivalSenders(arrived: Arrivals | undefined): Set<string> | undefined {
  if (!arrived) {
    return undefined;
  }
  return new Set([...arrived.senders, ...(arrived.receivedByEvent?.values() ?? [])]);
}

/**
 * Record an observed arrival for `sessionKey` and strip any active run belonging
 * to a different sender. Claimable `message_received` arrivals record under
 * `receivedByEvent` so a subsequent `steerGate` queue claim can clear them cleanly.
 */
export function observeArrival(
  arrivals: Map<string, Arrivals>,
  runs: Map<string, Run>,
  sessionKey: string,
  sender: string,
  proof?: Proof,
  tentativeEventId?: string,
): void {
  const now = Date.now();
  let arrived = arrivals.get(sessionKey);
  if (!arrived || arrived.at <= now - ARRIVAL_TTL_MS) {
    // What no run took up in time is forgotten, here and for every other session.
    for (const [key, stale] of arrivals) {
      if (stale.at <= now - ARRIVAL_TTL_MS) {
        arrivals.delete(key);
      }
    }
    arrived = {
      senders: new Set(),
      proven: false,
      events: new Set(),
      sourceRooms: new Map(),
      sourceSenders: new Map(),
      at: now,
    };
  }
  if (tentativeEventId) {
    arrived.receivedByEvent ??= new Map();
    arrived.receivedByEvent.set(tentativeEventId, sender);
  } else {
    arrived.senders.add(sender);
  }
  arrived.proven ||= proof !== undefined;
  arrived.at = now;
  if (proof?.eventId) {
    arrived.receivedByEvent?.delete(proof.eventId);
    arrived.events.add(proof.eventId);
    if (proof.sourceRoomId) {
      arrived.sourceRooms.set(proof.eventId, proof.sourceRoomId);
    }
    if (proof.sourceMatrixUserId) {
      arrived.sourceSenders.set(proof.eventId, {
        matrixUserId: proof.sourceMatrixUserId,
        ...(proof.sourceAccountId ? { accountId: proof.sourceAccountId } : {}),
      });
    }
  }
  remember(arrivals, sessionKey, arrived);
  for (const run of runs.values()) {
    if (run.sessionKey === sessionKey && run.sender !== sender) {
      delete run.sender;
      run.stripSeq = (run.stripSeq ?? 0) + 1;
    }
  }
}

/** Remove a tentative `message_received` entry once `steerGate` queues that event for its own turn. */
export function clearTentativeArrival(
  arrivals: Map<string, Arrivals>,
  sessionKey: string,
  eventId: string,
): void {
  const pendingArrival = arrivals.get(sessionKey);
  if (pendingArrival?.receivedByEvent?.delete(eventId)) {
    if (
      pendingArrival.senders.size === 0 &&
      pendingArrival.events.size === 0 &&
      pendingArrival.receivedByEvent.size === 0
    ) {
      arrivals.delete(sessionKey);
    }
  }
}

/** Consume one admitted native event while keeping any other queued same-sender events intact. */
export function consumeEventArrival(
  arrivals: Map<string, Arrivals>,
  sessionKey: string,
  arrived: Arrivals,
  eventId: string,
): void {
  arrived.events.delete(eventId);
  arrived.receivedByEvent?.delete(eventId);
  arrived.sourceRooms.delete(eventId);
  arrived.sourceSenders.delete(eventId);
  if (arrived.events.size > 0) {
    remember(arrivals, sessionKey, arrived);
  }
}
