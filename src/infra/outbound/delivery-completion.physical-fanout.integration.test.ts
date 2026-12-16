import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { chunkText } from "../../auto-reply/chunk.js";
import { resolvePendingFinalDeliveryCompletion } from "../../auto-reply/reply/pending-final-delivery.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  getDeliveryQueueEntryStatus,
  loadDeliveryQueueEntry,
} from "../delivery-queue-sqlite.test-support.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import {
  drainMatrixReconnect,
  matrixOutboundForQueueTest,
} from "./deliver.queue-integration.test-support.js";
import {
  installRecoveryHooks,
  markFinal,
  registerMatrix,
  seedDeliverySession,
} from "./delivery-completion.shard-test-support.js";
import { OUTBOUND_DELIVERY_QUEUE_NAME } from "./delivery-queue-media-staging.js";
import { enqueueDeliveryOnce } from "./delivery-queue-storage.js";
import { loadPendingDeliveries } from "./delivery-queue.test-helpers.js";

const fixtures = installRecoveryHooks(false);
const deliverOutboundPayloads = fixtures.deliver;

it.each(
  (["live", "recovery"] as const).flatMap((mode) =>
    (["text", "media", "formatted"] as const).flatMap((transport) =>
      (
        [
          "complete",
          "suppressed-first",
          "suppressed-last",
          "unidentified-first",
          "unidentified-last",
        ] as const
      ).map((disposition) => ({ mode, transport, disposition })),
    ),
  ),
)(
  "requires every physical send in one logical final ($mode, $transport, $disposition)",
  async ({ mode, transport, disposition }) => {
    const tmpDir = fixtures.tmpDir();
    const { scope, context, entry } = await seedDeliverySession(tmpDir);
    const payloads = [
      {
        text: "firstlast",
        ...(transport === "media"
          ? { mediaUrls: ["https://example.test/first.png", "https://example.test/second.png"] }
          : {}),
      },
    ];
    await markFinal(scope, entry, payloads, context);
    const completion = resolvePendingFinalDeliveryCompletion(payloads);
    assert(completion, "missing final custody");
    let physicalSends = 0;
    const send = vi.fn(async () => {
      const index = physicalSends++;
      const invalid = disposition.endsWith(index === 0 ? "first" : "last");
      return {
        channel: "matrix",
        messageId: invalid ? "" : index === 0 ? "first-id" : "second-id",
        ...(invalid && disposition.startsWith("suppressed")
          ? { outcome: "not_sent" as const }
          : {}),
      };
    });
    registerMatrix({
      ...matrixOutboundForQueueTest,
      chunker: chunkText,
      textChunkLimit: 5,
      ...(transport === "formatted"
        ? {
            sendFormattedText: async ({ onPlatformSendDispatch }) => {
              await onPlatformSendDispatch?.();
              return [await send(), await send()];
            },
          }
        : {}),
    });
    const progress: OutboundDeliveryResult[] = [];
    const runDelivery: typeof deliverOutboundPayloads = (params) =>
      deliverOutboundPayloads({
        ...params,
        deps: { matrix: send },
        onDeliveryResult: async (result) => {
          progress.push(result);
          await params.onDeliveryResult?.(result);
        },
      });
    const recover = () => fixtures.recover(runDelivery);
    const params = {
      cfg: {},
      ...context,
      payloads,
      deliveryCompletion: completion,
      deliveryIntentId: completion.deliveryId,
      queuePolicy: "required" as const,
    };
    if (mode === "live") {
      if (disposition === "complete") await runDelivery(params);
      else await expect(runDelivery(params)).rejects.toThrow("incomplete physical result");
    } else {
      await enqueueDeliveryOnce(params, completion.deliveryId, tmpDir);
      await recover();
    }
    const readReceipt = () =>
      loadSessionEntry(scope)?.pendingFinalDelivery?.deliveries?.[0]?.receipt;
    const receipt = (await readSessionEntryReadOnlyInWorker(scope))?.pendingFinalDelivery
      ?.deliveries?.[0]?.receipt;
    if (disposition === "complete") {
      expect(receipt).toMatchObject({
        resultCount: 2,
        platformMessageId: "second-id",
      });
      expect(progress.map((result) => result.messageId)).toEqual(["first-id", "second-id"]);
    } else {
      expect(receipt).toBeUndefined();
      expect(await loadPendingDeliveries(tmpDir)).toEqual([
        expect.objectContaining({ recoveryState: "unknown_after_send" }),
      ]);
      expect(progress.map((result) => result.messageId)).toEqual([
        disposition.endsWith("first") ? "second-id" : "first-id",
      ]);
    }
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      await recover();
    } finally {
      clock.mockRestore();
    }
    expect(send).toHaveBeenCalledTimes(2);
    const pending = await loadPendingDeliveries(tmpDir);
    if (mode === "recovery" && disposition.startsWith("unidentified")) {
      expect(pending).toEqual([
        expect.objectContaining({
          id: completion.deliveryId,
          recoveryState: "unknown_after_send",
          retryCount: 1,
        }),
      ]);
      await drainMatrixReconnect({ deliver: runDelivery, stateDir: tmpDir });
      expect(send).toHaveBeenCalledTimes(2);
      expect(await loadPendingDeliveries(tmpDir)).toEqual([]);
      expect(readReceipt()).toBeUndefined();
    } else {
      expect(pending).toEqual([]);
    }
    if (disposition !== "complete") {
      // Ordinary native finals have no required source-publication debt. After
      // failed reconciliation they retain a failed tombstone and unknown native
      // completion, while required publications retain their pending owner.
      expect(
        getDeliveryQueueEntryStatus(OUTBOUND_DELIVERY_QUEUE_NAME, completion.deliveryId, tmpDir),
      ).toBe("failed");
      expect(
        loadDeliveryQueueEntry(OUTBOUND_DELIVERY_QUEUE_NAME, completion.deliveryId, tmpDir, "all"),
      ).toMatchObject({ failedAt: expect.any(Number) });
      const member = (await readSessionEntryReadOnlyInWorker(scope))?.pendingFinalDelivery
        ?.deliveries?.[0];
      expect(member?.state).toBe("unknown");
      expect(member?.receipt).toBeUndefined();
    }
  },
);

it("retains an identified pending final when the receipt supplies the primary ID", async () => {
  const tmpDir = fixtures.tmpDir();
  const { scope, context, entry } = await seedDeliverySession(tmpDir);
  const payloads = [{ text: "The provider receipt identifies this final." }];
  await markFinal(scope, entry, payloads, context);
  const completion = resolvePendingFinalDeliveryCompletion(payloads);
  assert(completion, "missing final custody");
  registerMatrix();
  const send = vi.fn(async () => ({
    channel: "matrix",
    messageId: "unknown",
    receipt: createMessageReceiptFromOutboundResults({
      results: [{ channel: "matrix", messageId: "receipt-confirmed" }],
    }),
  }));
  await fixtures.deliverPendingFinal("live", context, payloads, completion, (params) =>
    deliverOutboundPayloads({ ...params, deps: { matrix: send } }),
  );
  expect(send).toHaveBeenCalledOnce();
  expect(loadSessionEntry(scope)?.pendingFinalDelivery?.deliveries?.[0]?.receipt).toMatchObject({
    platformMessageId: "receipt-confirmed",
    resultCount: 1,
  });
});
