import { expect, it } from "vitest";
import { readMatrixProjectionInventoryRevision } from "./projection-inventory-revision.js";
import { listReadOnlyMatrixSessionProjections } from "./projection-source.js";
import {
  removeBindingRecord,
  setBindingRecord,
  type MatrixThreadBindingRecord,
} from "./thread-bindings-shared.js";

it("advances the projection inventory revision only when a published room or its source changes", () => {
  const record: MatrixThreadBindingRecord = {
    accountId: "inventory-test",
    conversationId: "$thread",
    parentConversationId: "!projection:example",
    targetKind: "session",
    targetSessionKey: "agent:cellect-fi-user:slack:channel:c123:thread:1700000000.000001",
    boundBy: "session-projection-read-only",
    boundAt: 1,
    lastActivityAt: 1,
    sourceAccountId: "fi-user",
  };
  const before = readMatrixProjectionInventoryRevision();
  try {
    setBindingRecord(record);
    expect(readMatrixProjectionInventoryRevision()).toBe(before + 1);
    expect(listReadOnlyMatrixSessionProjections()).toContainEqual(
      expect.objectContaining({ roomId: record.parentConversationId, sourceAccountId: "fi-user" }),
    );
    setBindingRecord({ ...record, lastActivityAt: 2, registryGeneration: 5 });
    expect(readMatrixProjectionInventoryRevision()).toBe(before + 1);
    setBindingRecord({ ...record, sourceAccountId: "fi-admin" });
    expect(readMatrixProjectionInventoryRevision()).toBe(before + 2);
    expect(listReadOnlyMatrixSessionProjections()).toContainEqual(
      expect.objectContaining({ roomId: record.parentConversationId, sourceAccountId: "fi-admin" }),
    );
    removeBindingRecord(record);
    expect(readMatrixProjectionInventoryRevision()).toBe(before + 3);
    expect(listReadOnlyMatrixSessionProjections()).not.toContainEqual(
      expect.objectContaining({ roomId: record.parentConversationId }),
    );
  } finally {
    removeBindingRecord(record);
  }
});
