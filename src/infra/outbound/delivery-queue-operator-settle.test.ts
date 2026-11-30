import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindReplyPublication,
  registerReplyPublicationReceiptListener,
  requireReplyPublicationReceipt,
} from "../../auto-reply/reply-publication.js";
import * as sessions from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { captureDeliveryQueueStateContext } from "../delivery-queue-sqlite.js";
import { updateDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import { resolveDeliveryQueueStateEnv } from "../delivery-queue-state-context.js";
import { executeDeliveryQueueOperation } from "../delivery-queue-worker-store.js";
import * as completion from "./delivery-completion.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import {
  OPERATOR_SETTLED_UNSENT_PREFIX,
  settleQueuedDeliveryByOperator,
  type OperatorSettleRequest,
} from "./delivery-queue-operator-settle.js";
import { drainPendingDeliveriesCore, recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import * as queue from "./delivery-queue-storage.js";
import {
  createPendingFinalFixture,
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  readQueueStatus,
} from "./delivery-queue.test-helpers.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

const resolveAdapter = vi.hoisted(() => vi.fn());
vi.mock("./channel-resolution.js", () => ({
  resolveOutboundChannelMessageAdapter: resolveAdapter,
}));

describe("operator delivery settlement", () => {
  const { tmpDir } = installDeliveryQueueTmpDirHooks();
  const database = () =>
    openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: tmpDir() } });
  const log = () => ({ info: vi.fn(), warn: vi.fn() });
  const settle = (
    request: Partial<OperatorSettleRequest> & Pick<OperatorSettleRequest, "id">,
    options: { dryRun?: boolean; logger?: ReturnType<typeof log> } = {},
  ) =>
    settleQueuedDeliveryByOperator(
      { outcome: "unsent", reason: "owner decision", operator: "tester", ...request },
      { cfg: {}, log: options.logger ?? log(), stateDir: tmpDir(), dryRun: options.dryRun },
    );
  const projections = () =>
    executeDeliveryQueueOperation(captureDeliveryQueueStateContext(tmpDir()), tmpDir(), {
      type: "deliveryQueue.loadPublications",
      input: {},
    });
  const status = (id: string) => readQueueStatus(tmpDir(), id);

  beforeEach(() => resolveAdapter.mockReset());
  afterEach(() => {
    vi.restoreAllMocks();
    closeOpenClawAgentDatabasesForTest();
  });

  /** Recovery and the periodic drain must neither send nor reinspect a settled row. */
  async function expectNoRecoveryActivity() {
    const deliver = vi.fn();
    const recoveryLog = createRecoveryLog();
    const base = { cfg: {}, log: recoveryLog, deliver, stateDir: tmpDir() };
    await recoverPendingDeliveries(base);
    await drainPendingDeliveriesCore({
      ...base,
      drainKey: "test",
      logLabel: "test",
      selectEntry: () => ({ match: true }),
    });
    expect(deliver).not.toHaveBeenCalled();
    expect(resolveAdapter).not.toHaveBeenCalled();
    expect(recoveryLog.info).not.toHaveBeenCalledWith(expect.stringContaining("Found"));
    expect(recoveryLog.warn).not.toHaveBeenCalled();
  }

  async function enqueueMatrixPendingFinal(id: string) {
    const storePath = path.join(tmpDir(), "sessions.json");
    const sessionKey = "agent:main:matrix:channel:!room:example.org";
    const scope = { sessionKey, storePath, env: resolveDeliveryQueueStateEnv(tmpDir()) };
    const fixture = createPendingFinalFixture(storePath, id, sessionKey, {
      now: Date.now(),
      state: "queued",
      context: { channel: "matrix", to: "!room:example.org" },
    });
    await sessions.replaceSessionEntry(scope, fixture.entry);
    await queue.enqueueDeliveryOnce(
      {
        channel: "matrix",
        to: "!room:example.org",
        payloads: [{ text: "never sent" }],
        deliveryCompletion: fixture.completion,
      },
      id,
      tmpDir(),
    );
  }

  it("settles a pending Matrix row with a pending-final owner as proven unsent without sending", async () => {
    const id = "matrix-pending-final";
    await enqueueMatrixPendingFinal(id);
    const before = await queue.loadPendingDelivery(id, tmpDir());
    expect(before?.platformSendStartedAt).toBeUndefined();
    const settleOwner = vi.spyOn(completion, "settleDurableDelivery");
    const logger = log();

    const result = await settle({ id, reason: "never confirmed" }, { logger });

    expect(result.status).toBe("settled");
    expect(settleOwner).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pending-final" }),
      { rejectionError: `${OPERATOR_SETTLED_UNSENT_PREFIX}: never confirmed` },
      expect.anything(),
      expect.anything(),
    );
    expect(status(id)).toBe("failed");
    expect(logger.info).toHaveBeenCalledOnce();
    const line = logger.info.mock.calls[0]?.[0] as string;
    expect(line).toContain(`id=${id}`);
    expect(line).toContain("operator=tester");
    expect(line).not.toContain("never sent");
    expect(resolveAdapter).not.toHaveBeenCalled();
    await expectNoRecoveryActivity();
  });

  it("reports an unknown outcome, not a proven no-send, when the send may have started", async () => {
    const id = "matrix-started";
    await enqueueMatrixPendingFinal(id);
    updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
      ...entry,
      recoveryState: "unknown_after_send",
      platformSendStartedAt: Date.now() - 60_000,
    }));
    closeOpenClawStateDatabaseForTest();
    const settleOwner = vi.spyOn(completion, "settleDurableDelivery");

    const result = await settle({ id, reason: "never confirmed" });

    expect(result.status).toBe("settled");
    expect(settleOwner).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pending-final" }),
      { platformSendStarted: true },
      expect.anything(),
      expect.anything(),
    );
    expect(settleOwner).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rejectionError: expect.anything() }),
      expect.anything(),
      expect.anything(),
    );
    expect(status(id)).toBe("failed");
    expect(resolveAdapter).not.toHaveBeenCalled();
    await expectNoRecoveryActivity();
  });

  it("settles an unknown_after_send needs_review Slack row without a publication owner", async () => {
    const id = "slack-unknown";
    await queue.enqueueDeliveryOnce(
      { channel: "slack", to: "channel:C1", payloads: [{ text: "ambiguous" }] },
      id,
      tmpDir(),
    );
    updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
      ...entry,
      recoveryState: "unknown_after_send",
      platformSendStartedAt: Date.now() - 60_000,
      lastError:
        "needs_review: source final publication lacks a complete authenticated provider receipt",
    }));
    closeOpenClawStateDatabaseForTest();
    expect((await queue.loadPendingDelivery(id, tmpDir()))?.publicationOwner).toBeUndefined();

    const result = await settle({ id, reason: "never confirmed" });

    expect(result.status).toBe("settled");
    expect(result.state?.recoveryState).toBe("unknown_after_send");
    expect(status(id)).toBe("failed");
    // Unknown-send cleanup would resolve a channel adapter; this path must not.
    expect(resolveAdapter).not.toHaveBeenCalled();
    await expectNoRecoveryActivity();
  });

  it("dry-run reports state and plan and writes nothing", async () => {
    const id = "dry-run";
    await queue.enqueueDeliveryOnce(
      { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
      id,
      tmpDir(),
    );
    const before = JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()));
    const logger = log();
    const result = await settle({ id }, { dryRun: true, logger });
    expect(result).toMatchObject({ status: "planned", state: { channel: "matrix" } });
    expect(result.plan).toContain("no send");
    expect(status(id)).toBe("pending");
    expect(JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()))).toBe(before);
    expect(logger.info).not.toHaveBeenCalled();
    const delivered = await settle({ id, outcome: "delivered", eventId: "$e" }, { dryRun: true });
    expect(delivered.status).toBe("planned");
    expect(status(id)).toBe("pending");
  });

  it("refuses bad requests and unknown rows without touching the queue", async () => {
    await queue.enqueueDeliveryOnce(
      { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
      "bad-request",
      tmpDir(),
    );
    expect((await settle({ id: "bad-request", outcome: "delivered" })).status).toBe("refused");
    expect((await settle({ id: "bad-request", eventId: "$e" })).status).toBe("refused");
    expect((await settle({ id: "bad-request", reason: " " })).status).toBe("refused");
    expect((await settle({ id: "does-not-exist" })).status).toBe("not-found");
    expect(status("bad-request")).toBe("pending");
  });

  describe("delivered", () => {
    const destination = { channel: "slack", to: "channel:C1", accountId: "source" };
    async function queuedPublication() {
      const payload = { text: "final" };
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
      return await queue.enqueueDelivery(
        {
          ...destination,
          session: { key: "session", agentId: "main" },
          preparedBatch: { ...createUnmodifiedPreparedOutboundBatch([payload]), runId: "run" },
          queuePolicy: "required",
        },
        tmpDir(),
      );
    }

    it("acks with provider evidence and projects the publication like a normal ack", async () => {
      const id = await queuedPublication();
      const result = await settle({ id, outcome: "delivered", eventId: "event" });
      // No receipt listener runs offline, so the projection waits for the next gateway start.
      expect(result.status).toBe("settled-projection-pending");
      expect(await queue.loadPendingDelivery(id, tmpDir())).toBeNull();
      expect(await projections()).toHaveLength(1);

      const accepted = vi.fn(async () => {});
      const release = registerReplyPublicationReceiptListener(accepted);
      try {
        const deliver = vi.fn(async () => []);
        await recoverPendingDeliveries({
          cfg: {},
          log: createRecoveryLog(),
          deliver,
          stateDir: tmpDir(),
        });
        expect(accepted).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ runId: "run" }),
          expect.objectContaining({ messageId: "event", conversationId: "C1" }),
        );
        expect(deliver).not.toHaveBeenCalled();
        expect(await projections()).toEqual([]);
      } finally {
        release();
      }
      expect(resolveAdapter).not.toHaveBeenCalled();
    });

    it("refuses an inconsistent frozen route and leaves the row unchanged", async () => {
      const id = await queuedPublication();
      updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
        ...entry,
        publicationOwner: { ...(entry.publicationOwner as object), routeDigest: "0".repeat(64) },
      }));
      closeOpenClawStateDatabaseForTest();
      const before = JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()));
      const result = await settle({ id, outcome: "delivered", eventId: "event" });
      expect(result.status).toBe("refused");
      expect(result.detail).toContain("publication owner");
      expect(status(id)).toBe("pending");
      expect(JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()))).toBe(before);
      expect(await projections()).toEqual([]);
    });

    it("refuses a publication-bearing row that has no frozen owner", async () => {
      const id = await queuedPublication();
      updateDeliveryQueueEntryInDatabase(
        database(),
        OUTBOUND_DELIVERY_QUEUE_NAME,
        id,
        ({ publicationOwner: _dropped, ...entry }) => entry,
      );
      closeOpenClawStateDatabaseForTest();
      const result = await settle({ id, outcome: "delivered", eventId: "event" });
      expect(result.status).toBe("refused");
      expect(result.state?.publicationOwner).toBe("absent");
      expect(status(id)).toBe("pending");
      expect(await projections()).toEqual([]);
      // The same row can still be cleared as unsent.
      expect((await settle({ id })).status).toBe("settled");
    });

    it("acks a row with no publication requirement and records the receipt", async () => {
      const id = "plain-delivered";
      await queue.enqueueDeliveryOnce(
        {
          channel: "matrix",
          to: "!room:example.org",
          payloads: [{ text: "plain" }],
          completionRetention: { idPrefix: "plain", maxAgeMs: 86_400_000, maxEntries: 10 },
        },
        id,
        tmpDir(),
      );
      const result = await settle({ id, outcome: "delivered", eventId: "$event:example.org" });
      expect(result.status).toBe("settled");
      expect(await queue.loadCompletedDeliveryReceipt(id, tmpDir())).toEqual({
        platformMessageId: "$event:example.org",
      });
      await expectNoRecoveryActivity();
    });
  });
});
