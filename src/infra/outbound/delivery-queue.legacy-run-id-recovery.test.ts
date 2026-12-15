import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindReplyPublication,
  requireReplyPublicationReceipt,
} from "../../auto-reply/reply-publication.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import * as completion from "./delivery-completion.js";
import { captureDeliveryPublicationEvidence } from "./delivery-queue-publication-evidence.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery, loadPendingDelivery } from "./delivery-queue-storage.js";
import {
  asDeliverFn,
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
  beforeEach(() => {
    m.adapter.mockReset();
    vi.restoreAllMocks();
  });

  async function legacyRow(opts: { batchRunId?: string; sourceRunId?: string } = {}) {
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
          sessionKey: "session",
          storePath: "/nonexistent/sessions.json",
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
  const recover = (deliver = vi.fn(async () => [])) =>
    recoverPendingDeliveries({
      cfg: {},
      stateDir: tmpDir(),
      log: createRecoveryLog(),
      deliver: asDeliverFn(deliver),
    }).then((result) => ({ result, deliver }));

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
    const { id } = await legacyRow();
    const mark = vi
      .spyOn(completion, "markDurableDeliveryQueued")
      .mockResolvedValue({ state: "stale" });
    const { result, deliver } = await recover();
    expect(mark).toHaveBeenCalled();
    expect(result.recovered).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    expect(await loadPendingDelivery(id, tmpDir())).toBeNull();
    expect(await projections()).toEqual([]);
  });

  it("class b: delivered owner without provider proof goes terminal once, never resent", async () => {
    const { id } = await legacyRow();
    vi.spyOn(completion, "markDurableDeliveryQueued").mockResolvedValue({ state: "delivered" });
    const settle = vi.spyOn(completion, "settleDurableDelivery");
    m.adapter.mockReturnValue(undefined);
    const first = await recover();
    expect(first.deliver).not.toHaveBeenCalled();
    expect(await loadPendingDeliveries(tmpDir())).toHaveLength(0);
    expect(readQueueStatus(tmpDir(), id)).toBe("failed");
    // The owner must not be moved to unknown: that would owe the user a notice.
    expect(settle).not.toHaveBeenCalled();
    const second = await recover();
    expect(second.deliver).not.toHaveBeenCalled();
    expect(await projections()).toEqual([]);
  });

  it("class b control: a row with its own runId keeps ambiguous custody pending", async () => {
    const { id } = await legacyRow({ batchRunId: "run" });
    vi.spyOn(completion, "markDurableDeliveryQueued").mockResolvedValue({ state: "delivered" });
    m.adapter.mockReturnValue(undefined);
    const { deliver } = await recover();
    expect(deliver).not.toHaveBeenCalled();
    expect(readQueueStatus(tmpDir(), id)).toBe("pending");
  });
});
