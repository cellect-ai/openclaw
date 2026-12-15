import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindReplyPublication,
  requireReplyPublicationReceipt,
} from "../../auto-reply/reply-publication.js";
import * as sessions from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { resolveDeliveryQueueStateEnv } from "../delivery-queue-state-context.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import { captureDeliveryPublicationEvidence } from "./delivery-queue-publication-evidence.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery, loadPendingDelivery } from "./delivery-queue-storage.js";
import {
  asDeliverFn,
  createPendingFinalFixture,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
  readQueueStatus,
  setQueuedEntryState,
} from "./delivery-queue.test-helpers.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

// Rows enqueued before fork commit 03452563fca have a final publication with a
// runId while the prepared batch has none; sourceRunId on the lifecycle owner
// is the same run.
const m = vi.hoisted(() => ({ adapter: vi.fn() }));
vi.mock("./channel-resolution.js", () => ({ resolveOutboundChannelMessageAdapter: m.adapter }));

describe("legacy prepared batch without a propagated runId", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const context = () => captureDeliveryQueueStateContext(tmpDir());
  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
  });
  beforeEach(() => {
    m.adapter.mockReset();
  });

  const sessionKey = "session";
  // A real session store: "stale" has no matching delivery plan, "delivered" is terminal.
  async function ownerState(state: "stale" | "delivered") {
    const storePath = path.join(tmpDir(), "sessions.json");
    const { completion, entry } = createPendingFinalFixture(storePath, "d1", sessionKey, {
      now: Date.now(),
      stale: state === "stale",
      state: state as never,
      context: { channel: "slack", to: "channel:C1" },
    });
    await sessions.replaceSessionEntry(
      { sessionKey, storePath, env: resolveDeliveryQueueStateEnv(tmpDir()) },
      { ...entry, pendingFinalDelivery: { ...entry.pendingFinalDelivery, sourceRunId: "run" } },
    );
    return completion;
  }

  async function legacyRow(
    opts: { batchRunId?: string; sourceRunId?: string; owner?: "stale" | "delivered" } = {},
  ) {
    const destination = { channel: "slack", to: "channel:C1", accountId: "source" };
    const payload = { text: "legacy final" };
    bindReplyPublication(
      {},
      {
        payload,
        kind: "final",
        channel: "slack",
        sessionKey: "session",
        runId: "run",
        context: { accountId: "source" },
      },
    );
    requireReplyPublicationReceipt(payload);
    const batch = createUnmodifiedPreparedOutboundBatch([payload]);
    const owned = opts.owner ? await ownerState(opts.owner) : undefined;
    const id = await enqueueDelivery(
      {
        ...destination,
        session: { key: "session", agentId: "agent" },
        preparedBatch: opts.batchRunId ? { ...batch, runId: opts.batchRunId } : batch,
        queuePolicy: "required",
        requireUnknownSendReconciliation: true,
        deliveryCompletion: {
          kind: "pending-final",
          deliveryId: "d1",
          intentId: "i1",
          sessionId: "s1",
          sessionKey,
          storePath: "/nonexistent/sessions.json",
          ...owned,
          sourceRunId: opts.sourceRunId ?? "run",
        },
      },
      tmpDir(),
    );
    setQueuedEntryState(tmpDir(), id, {
      retryCount: 3,
      platformSendStartedAt: Date.now(),
      recoveryState: "unknown_after_send",
    });
    const evidence = captureDeliveryPublicationEvidence(
      [{ channel: "slack", messageId: "event" }],
      destination,
    );
    if (!evidence) throw new Error("evidence required");
    return { id, evidence };
  }
  const projections = () =>
    executeDeliveryQueueOperation(context(), tmpDir(), {
      type: "deliveryQueue.loadPublications",
      input: {},
    });
  const recover = (deliver = vi.fn(async () => [])) => {
    const log = createRecoveryLog();
    return recoverPendingDeliveries({
      cfg: {},
      stateDir: tmpDir(),
      log,
      deliver: asDeliverFn(deliver),
    }).then((result) => {
      console.log("DBG", JSON.stringify([result, log.warn.mock.calls, log.info.mock.calls, log.error.mock.calls]).slice(0, 1500));
      return { result, deliver };
    });
  };

  it("class a: acks provider evidence when publication.runId equals sourceRunId", async () => {
    const { id, evidence } = await legacyRow();
    await executeDeliveryQueueOperation(context(), tmpDir(), {
      type: "deliveryQueue.ack",
      input: { id, stateDir: tmpDir(), options: { publicationEvidence: evidence } },
    });
    expect(await loadPendingDelivery(id, tmpDir())).toBeNull();
    expect(await projections()).toHaveLength(1);
  });

  it.each([
    ["a different sourceRunId", { sourceRunId: "other" }],
    ["a different batch runId", { batchRunId: "other" }],
  ])("still rejects evidence with %s", async (_name, opts) => {
    const { id, evidence } = await legacyRow(opts);
    await expect(
      executeDeliveryQueueOperation(context(), tmpDir(), {
        type: "deliveryQueue.ack",
        input: { id, stateDir: tmpDir(), options: { publicationEvidence: evidence } },
      }),
    ).rejects.toThrow("does not match its durable owner");
    expect(await loadPendingDelivery(id, tmpDir())).not.toBeNull();
  });

  it("class c: a stale lifecycle owner settles the row without projection or resend", async () => {
    const { id } = await legacyRow({ owner: "stale" });
    const { result, deliver } = await recover();
        expect(result.recovered).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    expect(await loadPendingDelivery(id, tmpDir())).toBeNull();
    expect(await projections()).toEqual([]);
  });

  it("class b: delivered owner without provider proof goes terminal once, never resent", async () => {
    const { id } = await legacyRow({ owner: "delivered" });
    m.adapter.mockReturnValue(undefined);
    const first = await recover();
    expect(first.deliver).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    expect(readQueueStatus(tmpDir(), id)).toBe("failed");
    // The owner must not be moved to unknown: that would owe the user a notice.
    const session = await sessions.loadSessionEntry({
      sessionKey,
      storePath: path.join(tmpDir(), "sessions.json"),
      env: resolveDeliveryQueueStateEnv(tmpDir()),
    });
    expect(session?.pendingDeliveryNotice).toBeUndefined();
    expect(session?.pendingFinalDelivery?.deliveries?.[0]?.state).toBe("delivered");
    const second = await recover();
    expect(second.deliver).not.toHaveBeenCalled();
    expect(await projections()).toEqual([]);
  });

  it("class b control: a row with its own runId keeps ambiguous custody pending", async () => {
    const { id } = await legacyRow({ batchRunId: "run", owner: "delivered" });
    m.adapter.mockReturnValue(undefined);
    const { deliver } = await recover();
    expect(deliver).not.toHaveBeenCalled();
    expect(readQueueStatus(tmpDir(), id)).toBe("pending");
  });
});
