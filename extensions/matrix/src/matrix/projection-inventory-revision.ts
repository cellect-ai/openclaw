import type { MatrixThreadBindingRecord } from "./thread-bindings-shared.js";

let revision = 0;

export function readMatrixProjectionInventoryRevision(): number {
  return revision;
}

export function projectsReadOnlyRoom(record: MatrixThreadBindingRecord | undefined): boolean {
  return Boolean(
    record?.parentConversationId &&
    (record.boundBy === "session-projection-read-only" ||
      record.boundBy === "session-projection-slack-direct"),
  );
}

/** Activity and source-registry receipts do not change the discovery inventory. */
export function noteMatrixProjectionBindingChange(
  before: MatrixThreadBindingRecord | undefined,
  after: MatrixThreadBindingRecord | undefined,
): void {
  if (!projectsReadOnlyRoom(before) && !projectsReadOnlyRoom(after)) {
    return;
  }
  const left = before?.externalSource;
  const right = after?.externalSource;
  if (
    before?.boundBy !== after?.boundBy ||
    before?.boundAt !== after?.boundAt ||
    before?.parentConversationId !== after?.parentConversationId ||
    before?.targetSessionKey !== after?.targetSessionKey ||
    before?.sourceAccountId !== after?.sourceAccountId ||
    left?.provider !== right?.provider ||
    left?.workspaceId !== right?.workspaceId ||
    left?.channelId !== right?.channelId ||
    left?.rootMessageId !== right?.rootMessageId ||
    left?.peerSenderId !== right?.peerSenderId
  ) {
    revision++;
  }
}
