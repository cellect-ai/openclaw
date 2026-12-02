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
import * as ownerState from "./deliver-queue-state.js";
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
import * as audit from "./outbound-audit.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";
import * as targetNormalization from "./target-normalization.js";

const SLACK_TS = "1700000000.000100";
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
    expect(line).toContain(`id=${JSON.stringify(id)}`);
    expect(line).toContain('operator="tester"');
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
    closeOpenClawAgentDatabasesForTest();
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

  it("records an unknown outcome in the row and audit terminals for a started send, failed otherwise", async () => {
    const started = "audit-started";
    const fresh = "audit-fresh";
    for (const id of [started, fresh]) {
      await queue.enqueueDeliveryOnce(
        { channel: "slack", to: "channel:C1", payloads: [{ text: "x" }] },
        id,
        tmpDir(),
      );
    }
    updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, started, (e) => ({
      ...e,
      recoveryState: "unknown_after_send",
      platformSendStartedAt: Date.now() - 60_000,
    }));
    closeOpenClawStateDatabaseForTest();
    const emit = vi.spyOn(audit, "emitOutboundAuditTerminals");
    const outcomes = async (id: string) => {
      emit.mockClear();
      expect((await settle({ id })).status).toBe("settled");
      const call = emit.mock.calls.at(-1)?.[0];
      const terminals = typeof call?.terminals === "function" ? call.terminals() : call?.terminals;
      return JSON.stringify(terminals);
    };
    expect(await outcomes(started)).toContain('"outcome":"unknown"');
    const freshTerminals = await outcomes(fresh);
    expect(freshTerminals).toContain('"outcome":"failed"');
    expect(freshTerminals).not.toContain("unknown");
  });

  it("treats platformSendStartedAt alone as an unknown outcome in settlement, owner and audit", async () => {
    const id = "audit-started-only";
    await enqueueMatrixPendingFinal(id);
    updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
      ...entry,
      platformSendStartedAt: Date.now() - 60_000,
    }));
    closeOpenClawStateDatabaseForTest();
    closeOpenClawAgentDatabasesForTest();
    const loaded = await queue.loadPendingDelivery(id, tmpDir());
    expect(loaded?.recoveryState).toBeUndefined();
    const emit = vi.spyOn(audit, "emitOutboundAuditTerminals");
    const settleOwner = vi.spyOn(completion, "settleDurableDelivery");
    expect((await settle({ id })).status).toBe("settled");
    const call = emit.mock.calls.at(-1)?.[0];
    const terminals = typeof call?.terminals === "function" ? call.terminals() : call?.terminals;
    expect(JSON.stringify(terminals)).toContain('"outcome":"unknown"');
    expect(settleOwner).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pending-final" }),
      { platformSendStarted: true },
      expect.anything(),
      expect.anything(),
    );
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

  describe("staged settlement", () => {
    async function stage(id: string, unknownSendCleanup: boolean) {
      await queue.enqueueDeliveryOnce(
        { channel: "slack", to: "channel:C1", payloads: [{ text: "x" }] },
        id,
        tmpDir(),
      );
      updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (e) => ({
        ...e,
        recoveryState: "unknown_after_send",
        platformSendStartedAt: Date.now() - 60_000,
      }));
      closeOpenClawStateDatabaseForTest();
      const entry = (await queue.loadPendingDelivery(id, tmpDir()))!;
      const staged = await queue.stageDeliveryFailureSettlement(
        entry,
        unknownSendCleanup
          ? { error: "gateway error", outcome: "unknown", unknownSendCleanup: true }
          : { error: "gateway error", outcome: "failed" },
        tmpDir(),
        undefined,
        captureDeliveryQueueStateContext(tmpDir()),
      );
      expect(staged?.settlement).toBeDefined();
    }

    it("refuses a staged settlement that still needs adapter cleanup, dry-run included", async () => {
      await stage("staged-cleanup", true);
      for (const dryRun of [true, false]) {
        const result = await settle({ id: "staged-cleanup" }, { dryRun });
        expect(result.status).toBe("refused");
        expect(result.detail).toContain("staged settlement present; finish through the Gateway");
        expect(result.state?.stagedSettlement).toBe(true);
      }
      expect(status("staged-cleanup")).toBe("failed");
      expect(
        (await queue.loadUnfinishedDelivery("staged-cleanup", tmpDir()))?.settlement,
      ).toBeDefined();
      expect(resolveAdapter).not.toHaveBeenCalled();
    });

    it("refuses delivered on a staged settlement, dry-run included, without suggesting unsent after cleanup", async () => {
      await stage("staged-delivered-plain", false);
      await stage("staged-delivered-cleanup", true);
      for (const dryRun of [true, false]) {
        const plain = await settle(
          { id: "staged-delivered-plain", outcome: "delivered", eventId: SLACK_TS },
          { dryRun },
        );
        expect(plain.status).toBe("refused");
        expect(plain.detail).toContain("settle it as unsent");
        const cleanup = await settle(
          { id: "staged-delivered-cleanup", outcome: "delivered", eventId: SLACK_TS },
          { dryRun },
        );
        expect(cleanup.status).toBe("refused");
        expect(cleanup.detail).toContain("finish through the Gateway");
        expect(cleanup.detail).not.toContain("unsent");
      }
      expect(resolveAdapter).not.toHaveBeenCalled();
    });

    it("reuses a staged settlement without cleanup and says the earlier error was kept", async () => {
      await stage("staged-plain", false);
      const dry = await settle({ id: "staged-plain" }, { dryRun: true });
      expect(dry.status).toBe("planned");
      expect(dry.state?.stagedSettlement).toBe(true);
      expect(dry.plan).toContain("earlier error is kept");
      const result = await settle({ id: "staged-plain" });
      expect(result.status).toBe("settled");
      expect(result.detail).toContain("earlier error was kept");
      expect(status("staged-plain")).toBe("failed");
      expect(resolveAdapter).not.toHaveBeenCalled();
    });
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
      const result = await settle({ id, outcome: "delivered", eventId: SLACK_TS });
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
          expect.objectContaining({ messageId: SLACK_TS, conversationId: "C1" }),
        );
        expect(deliver).not.toHaveBeenCalled();
        expect(await projections()).toEqual([]);
      } finally {
        release();
      }
      expect(resolveAdapter).not.toHaveBeenCalled();
    });

    it("acks with the frozen route when the offline normalizer disagrees with the host that admitted the row", async () => {
      const id = await queuedPublication();
      closeOpenClawStateDatabaseForTest();
      // The offline CLI has no channel plugins, so its normalizer can differ from the admitting host's.
      vi.spyOn(targetNormalization, "normalizeTargetForProvider").mockReturnValue("channel:c1");
      const result = await settle({ id, outcome: "delivered", eventId: SLACK_TS });
      expect(result.status).toBe("settled-projection-pending");
      expect(await queue.loadPendingDelivery(id, tmpDir())).toBeNull();
      expect(await projections()).toHaveLength(1);
    });

    it("refuses an inconsistent frozen route and leaves the row unchanged", async () => {
      const id = await queuedPublication();
      updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => ({
        ...entry,
        publicationOwner: {
          ...((entry as { publicationOwner?: object }).publicationOwner ?? {}),
          routeDigest: "0".repeat(64),
        },
      }));
      closeOpenClawStateDatabaseForTest();
      const before = JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()));
      const result = await settle({ id, outcome: "delivered", eventId: SLACK_TS });
      expect(result.status).toBe("refused");
      expect(result.detail).toContain("publication owner");
      expect(status(id)).toBe("pending");
      expect(JSON.stringify(await queue.loadPendingDelivery(id, tmpDir()))).toBe(before);
      expect(await projections()).toEqual([]);
    });

    it("refuses a publication-bearing row that has no frozen owner", async () => {
      const id = await queuedPublication();
      updateDeliveryQueueEntryInDatabase(database(), OUTBOUND_DELIVERY_QUEUE_NAME, id, (entry) => {
        const { publicationOwner: _dropped, ...rest } = entry as Record<string, unknown>;
        return rest as typeof entry;
      });
      closeOpenClawStateDatabaseForTest();
      const result = await settle({ id, outcome: "delivered", eventId: SLACK_TS });
      expect(result.status).toBe("refused");
      expect(result.state?.publicationOwner).toBe("absent");
      expect(status(id)).toBe("pending");
      expect(await projections()).toEqual([]);
      // The same row can still be cleared as unsent.
      expect((await settle({ id })).status).toBe("settled");
    });

    it("refuses an event id with the wrong shape for the channel", async () => {
      await queue.enqueueDeliveryOnce(
        { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
        "shape-matrix",
        tmpDir(),
      );
      await queue.enqueueDeliveryOnce(
        { channel: "slack", to: "channel:C1", payloads: [{ text: "x" }] },
        "shape-slack",
        tmpDir(),
      );
      for (const [id, eventId, detail] of [
        ["shape-matrix", "event-without-dollar", "matrix event id must look like"],
        ["shape-matrix", "$has space", "must not contain whitespace"],
        ["shape-slack", "not-a-ts", "slack event id must be a message ts"],
      ] as const) {
        const result = await settle({ id, outcome: "delivered", eventId });
        expect(result.status).toBe("refused");
        expect(result.detail).toContain(detail);
        expect(status(id)).toBe("pending");
      }
    });

    it("refuses delivered for a multi-payload row", async () => {
      await queue.enqueueDeliveryOnce(
        {
          channel: "matrix",
          to: "!room:example.org",
          payloads: [{ text: "a" }, { text: "b" }],
        },
        "multi",
        tmpDir(),
      );
      const result = await settle({ id: "multi", outcome: "delivered", eventId: "$e" });
      expect(result.status).toBe("refused");
      expect(result.detail).toContain("single-payload");
      expect(status("multi")).toBe("pending");
    });

    it("makes the row terminal and warns when the ack throws", async () => {
      const id = "ack-throws";
      await queue.enqueueDeliveryOnce(
        { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
        id,
        tmpDir(),
      );
      const create = ownerState.createQueuedDeliveryOwner;
      vi.spyOn(ownerState, "createQueuedDeliveryOwner").mockImplementation((...args) => {
        const owner = create(...args);
        owner.ack = async () => {
          throw new Error("ack exploded");
        };
        return owner;
      });
      const result = await settle({ id, outcome: "delivered", eventId: "$e" });
      expect(result.status).toBe("partial");
      expect(result.detail).toContain("row moved to failed");
      expect(status(id)).toBe("failed");
      vi.restoreAllMocks();
      await expectNoRecoveryActivity();
    });

    describe("ack failure", () => {
      const enqueuePlain = (id: string) =>
        queue.enqueueDeliveryOnce(
          { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
          id,
          tmpDir(),
        );
      const mockOwner = (patch: (owner: ownerState.QueuedDeliveryOwner) => void) => {
        const create = ownerState.createQueuedDeliveryOwner;
        vi.spyOn(ownerState, "createQueuedDeliveryOwner").mockImplementation((...args) => {
          const owner = create(...args);
          patch(owner);
          return owner;
        });
      };

      it("reports not-found when the ack error is ENOENT, without retiring", async () => {
        const id = "ack-enoent";
        await enqueuePlain(id);
        const retire = vi.fn();
        mockOwner((owner) => {
          owner.ack = async () => {
            throw Object.assign(new Error("gone"), { code: "ENOENT" });
          };
          owner.retire = retire;
        });
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(result.status).toBe("not-found");
        expect(retire).not.toHaveBeenCalled();
      });

      it("reports not-found when the row vanished before retire", async () => {
        const id = "retire-vanished";
        await enqueuePlain(id);
        mockOwner((owner) => {
          owner.ack = async () => {
            throw new Error("ack exploded");
          };
          owner.retire = async () => {
            throw new Error(`No pending outbound delivery queue entry ${id}`);
          };
        });
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(result.status).toBe("not-found");
        expect(result.detail).toContain("already gone");
      });

      it("drops the do-not-start warning once the row is terminal", async () => {
        const id = "retire-ok";
        await enqueuePlain(id);
        mockOwner((owner) => {
          owner.ack = async () => {
            throw new Error("ack exploded");
          };
        });
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(result.status).toBe("partial");
        expect(result.detail).toContain("row moved to failed");
        expect(result.detail).not.toContain("do not start the Gateway");
        expect(status(id)).toBe("failed");
      });

      it("keeps the warning when retire itself fails", async () => {
        const id = "retire-fails";
        await enqueuePlain(id);
        mockOwner((owner) => {
          owner.ack = async () => {
            throw new Error("ack exploded");
          };
          owner.retire = async () => {
            throw new Error("disk full");
          };
        });
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(result.status).toBe("partial");
        expect(result.detail).toContain("could not retire the row (disk full)");
        expect(result.detail).toContain("do not start the Gateway");
        expect(status(id)).toBe("pending");
      });

      it("retires the row when the completion owner throws before the ack", async () => {
        const id = "owner-throws";
        await enqueuePlain(id);
        updateDeliveryQueueEntryInDatabase(
          database(),
          OUTBOUND_DELIVERY_QUEUE_NAME,
          id,
          (entry) => ({
            ...entry,
            deliveryCompletion: { kind: "pending-final" } as never,
          }),
        );
        closeOpenClawStateDatabaseForTest();
        vi.spyOn(completion, "settleDurableDelivery").mockRejectedValue(new Error("owner down"));
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(result.status).toBe("partial");
        expect(result.detail).toContain("owner down");
        expect(status(id)).toBe("failed");
      });

      it("retires the row when the ack throws after the completion owner was told sent", async () => {
        const id = "owner-told-ack-throws";
        await enqueuePlain(id);
        updateDeliveryQueueEntryInDatabase(
          database(),
          OUTBOUND_DELIVERY_QUEUE_NAME,
          id,
          (entry) => ({
            ...entry,
            deliveryCompletion: { kind: "pending-final" } as never,
          }),
        );
        closeOpenClawStateDatabaseForTest();
        const told = vi
          .spyOn(completion, "settleDurableDelivery")
          .mockResolvedValue(undefined as never);
        mockOwner((owner) => {
          owner.ack = async () => {
            throw new Error("ack exploded");
          };
        });
        const result = await settle({ id, outcome: "delivered", eventId: "$e" });
        expect(told).toHaveBeenCalledOnce();
        expect(result.status).toBe("partial");
        expect(result.detail).toContain("ack exploded");
        expect(status(id)).toBe("failed");
      });
    });

    it("logs the event id in the audit line for delivered", async () => {
      const id = "audit-event";
      await queue.enqueueDeliveryOnce(
        { channel: "matrix", to: "!room:example.org", payloads: [{ text: "x" }] },
        id,
        tmpDir(),
      );
      const logger = log();
      const result = await settle({ id, outcome: "delivered", eventId: "$ev1" }, { logger });
      expect(result.status).toBe("settled");
      expect(logger.info.mock.calls[0]?.[0]).toContain(`eventId=${JSON.stringify("$ev1")}`);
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
      const result = await settle({ id, outcome: "delivered", eventId: "$event_abc" });
      expect(result.status).toBe("settled");
      expect(await queue.loadCompletedDeliveryReceipt(id, tmpDir())).toEqual({
        platformMessageId: "$event_abc",
      });
      await expectNoRecoveryActivity();
    });
  });
});
