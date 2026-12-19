import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createPersonalReplyDraft,
  discoverPersonalMailPage,
  readPersonalMailThread,
  readPersonalMailAttachment,
  personalMailContinuation,
  PERSONAL_MAIL_PREFER,
} from "./m365-personal-intake.js";

const mailbox = "owner@example.com",
  messageId = "incoming-message-1";
const date = "2026-11-08T01:00:00.000Z";
const delta =
  "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=synthetic";
const recipient = (address) => ({ emailAddress: { address } });
const message = (changes = {}) => ({
  id: messageId,
  conversationId: "thread-1",
  internetMessageId: "<source@example.com>",
  receivedDateTime: date,
  sentDateTime: date,
  isDraft: false,
  from: recipient("sender@example.com"),
  sender: recipient("sender@example.com"),
  replyTo: [],
  toRecipients: [recipient(mailbox)],
  ccRecipients: [],
  subject: "Please confirm the document",
  body: { contentType: "text", content: "Can you confirm the drawing revision?" },
  hasAttachments: false,
  parentFolderId: "inbox-folder",
  ...changes,
});

function fixture() {
  const f = {
    source: message(),
    messages: [message()],
    attachments: [],
    active: true,
    writes: [],
    calls: [],
    page2: null,
    mutateBeforeWrite: null,
    nextDelta: { value: [], "@odata.deltaLink": delta },
  };
  f.assertCurrent = async () => {
    if (!f.active) throw new Error("revoked");
  };
  f.request = async (route, options) => {
    f.calls.push(route);
    assert.equal(options.headers.Prefer, PERSONAL_MAIL_PREFER);
    if (route.startsWith("/me/mailFolders/inbox/messages/delta"))
      return structuredClone(f.nextDelta);
    if (route.startsWith("/me/mailFolders/sentitems")) return { id: "sent-folder" };
    if (route.includes("/attachments?")) return { value: structuredClone(f.attachments) };
    if (route.startsWith(`/me/messages/${messageId}?`)) return structuredClone(f.source);
    if (route.startsWith("/me/messages/new-draft-message?"))
      return {
        id: "new-draft-message",
        conversationId: "thread-1",
        isDraft: true,
        from: recipient(mailbox),
        toRecipients: [recipient("sender@example.com")],
        ccRecipients: [],
        bccRecipients: [],
        ...(f.savedDraft ?? {}),
      };
    if (route === "/me/messages?$skiptoken=second") return structuredClone(f.page2);
    if (route.startsWith("/me/messages?"))
      return {
        value: structuredClone(f.messages),
        ...(f.page2
          ? { "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=second" }
          : {}),
      };
    throw new Error("Unexpected provider route");
  };
  f.writeDraft = async (input, beforeCreate) => {
    await f.mutateBeforeWrite?.();
    await beforeCreate();
    f.writes.push(input);
    return {
      messageId: "new-draft-message",
      draftRevision: "draft-v1-synthetic",
      isDraft: true,
      verified: true,
      sent: false,
    };
  };
  return f;
}
const read = (f) => readPersonalMailThread({ mailbox, messageId }, f);

test("an addressed provider-verified alias is preserved and its own replies suppress new work", async () => {
  const f = fixture();
  f.ownAddresses = [mailbox, "alias@example.com"];
  f.source.toRecipients = [recipient("alias@example.com")];
  f.messages = [structuredClone(f.source)];
  f.savedDraft = { from: recipient("alias@example.com") };
  const source = await read(f);
  await createPersonalReplyDraft(
    {
      mailbox,
      messageId,
      sourceRevision: source.revision,
      operationId: "a".repeat(64),
      bodyText: "Confirmed.",
    },
    f,
  );
  assert.equal(f.writes[0].from, "alias@example.com");
  f.messages.push(
    message({
      id: "own-alias-reply",
      from: recipient("alias@example.com"),
      parentFolderId: "archive-folder",
    }),
  );
  assert.equal((await read(f)).replied, true);
});

test("attached reply uses one MIME creation and verifies the saved attachment bytes", async () => {
  for (const correct of [true, false]) {
    const f = fixture(),
      bytes = Buffer.from("source drawing bytes");
    const file = {
      name: "drawing.pdf",
      contentType: "application/pdf",
      contentBytes: bytes.toString("base64"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const request = f.request,
      write = f.writeDraft;
    f.request = async (route, options) =>
      route.includes("/attachments/attachment-1")
        ? {
            "@odata.type": "#microsoft.graph.fileAttachment",
            ...file,
            contentBytes: correct
              ? file.contentBytes
              : Buffer.from("wrong bytes").toString("base64"),
          }
        : request(route, options);
    f.writeDraft = async (input, beforeCreate, mime) => {
      assert.equal(typeof mime, "string");
      const result = await write(input, beforeCreate);
      f.attachments = [
        { id: "attachment-1", name: file.name, contentType: file.contentType, size: bytes.length },
      ];
      return result;
    };
    const source = await read(f);
    const pending = createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: source.revision,
        operationId: "a".repeat(64),
        bodyText: "See the attached drawing.",
        attachments: [file],
      },
      f,
    );
    if (correct) assert.equal((await pending).verified, true);
    else await assert.rejects(pending, /attachments_unverified/);
    assert.equal(f.writes.length, 1);
  }
});

test("discovery ignores old mail, drafts and removals and persists the full opaque cursor", async () => {
  const f = fixture();
  f.nextDelta.value = [
    message(),
    message({ id: "old-message", receivedDateTime: "2020-01-01T00:00:00Z" }),
    message({ id: "draft-message", isDraft: true }),
    { id: "deleted-message", "@removed": { reason: "deleted" } },
  ];
  const result = await discoverPersonalMailPage({ mailbox, startedAt: date }, f);
  assert.deepEqual(result.candidates, [{ messageId, threadId: "thread-1", receivedAt: date }]);
  assert.deepEqual(result.removed, ["deleted-message"]);
  assert.equal(result.cursor, delta);
  assert.equal(result.caughtUp, true);
  assert.ok(!f.calls[0].includes("$filter"));
});

test("partial delta records are resolved rather than silently lost", async () => {
  const f = fixture();
  f.nextDelta.value = [{ id: messageId }];
  const result = await discoverPersonalMailPage({ mailbox, startedAt: date }, f);
  assert.equal(result.candidates.length, 1);
  assert.equal(f.calls.length, 2);
});

test("a missing continuation or revoked enrollment never advances discovery", async () => {
  const f = fixture();
  f.nextDelta = { value: [] };
  await assert.rejects(
    discoverPersonalMailPage({ mailbox, startedAt: date }, f),
    /delta_cursor_required/,
  );
  f.active = false;
  await assert.rejects(discoverPersonalMailPage({ mailbox, startedAt: date }, f), /revoked/);
});

test("continuations cannot change Graph account, origin or resource", () => {
  for (const bad of [
    "https://evil.example/v1.0/me/messages?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/users/other/messages?$skiptoken=x",
    "https://graph.microsoft.com/beta/me/messages?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=x#fragment",
    "https://user@graph.microsoft.com/v1.0/me/messages?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/me/drive?$skiptoken=x",
  ])
    assert.throws(() => personalMailContinuation(bad, "/me/messages"), /invalid_continuation/);
});

test("Graph OData inbox cursors round-trip through the exact canonical resource", async () => {
  const f = fixture();
  const cursor =
    "https://graph.microsoft.com/v1.0/me/mailFolders('inbox')/messages/delta?$deltatoken=opaque%2Bvalue%2F%3D";
  f.nextDelta = { value: [], "@odata.deltaLink": cursor };
  const initial = await discoverPersonalMailPage({ mailbox, startedAt: date }, f);
  assert.equal(initial.cursor, cursor);
  assert.equal(initial.caughtUp, true);
  await discoverPersonalMailPage({ mailbox, startedAt: date, cursor: initial.cursor }, f);
  assert.equal(
    f.calls.at(-1),
    "/me/mailFolders/inbox/messages/delta?$deltatoken=opaque%2Bvalue%2F%3D",
  );
  for (const path of [
    "/me/mailFolders('sentitems')/messages/delta",
    "/users/other/mailFolders('inbox')/messages/delta",
    "/me/mailFolders('inbox')/messages",
    "/me/mailFolders('inbox')/messages/delta/extra",
  ])
    assert.throws(
      () =>
        personalMailContinuation(
          `https://graph.microsoft.com/v1.0${path}?$deltatoken=x`,
          "/me/mailFolders/inbox/messages/delta",
        ),
      /invalid_continuation/,
    );
});

test("OData attachment continuations retain the selected message boundary", () => {
  const path = "/me/messages/selected-id/attachments";
  assert.equal(
    personalMailContinuation(
      "https://graph.microsoft.com/v1.0/me/messages('selected-id')/attachments?$skiptoken=opaque%2Btoken",
      path,
    ),
    path + "?$skiptoken=opaque%2Btoken",
  );
  for (const other of [
    "/me/messages('other-id')/attachments",
    "/users/other/messages('selected-id')/attachments",
    "/me/messages('selected-id')/attachments/extra",
  ])
    assert.throws(
      () => personalMailContinuation(`https://graph.microsoft.com/v1.0${other}?$skiptoken=x`, path),
      /invalid_continuation/,
    );
});

test("source revisions do not change because a user read or categorized the message", async () => {
  const f = fixture(),
    before = await read(f);
  f.source.changeKey = "new-read-state";
  f.source.isRead = true;
  f.messages[0].categories = ["Read later"];
  assert.equal((await read(f)).revision, before.revision);
  assert.equal(before.eligible, true);
  f.source.body.content = "A changed request";
  f.messages = [structuredClone(f.source)];
  assert.notEqual((await read(f)).revision, before.revision);
});

test("a reply on a subsequent page prevents preparation", async () => {
  const f = fixture();
  f.page2 = {
    value: [
      message({
        id: "sent-message-1",
        from: recipient(mailbox),
        parentFolderId: "sent-folder",
        sentDateTime: "2026-11-08T01:03:00Z",
        receivedDateTime: "2026-11-08T01:03:00Z",
      }),
    ],
  };
  const result = await read(f);
  assert.equal(result.replied, true);
  assert.equal(result.eligible, false);
});

test("an existing user draft on another page prevents a second draft", async () => {
  const f = fixture();
  f.page2 = { value: [message({ id: "user-draft-1", isDraft: true })] };
  const result = await read(f);
  assert.equal(result.userDraftPresent, true);
  assert.equal(result.eligible, false);
});

test("new incoming messages and simultaneous arrivals supersede stale work", async () => {
  const f = fixture();
  f.messages.push(message({ id: "incoming-message-2", receivedDateTime: "2026-11-08T01:01:00Z" }));
  assert.equal((await read(f)).eligible, false);
  f.messages[1].receivedDateTime = date;
  assert.equal((await read(f)).eligible, false);
});

test("failed Sent lookup, incomplete pagination and scope drift are never considered clear", async () => {
  const f = fixture();
  f.page2 = {
    value: [],
    "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=second",
  };
  await assert.rejects(read(f), /pagination_cycle/);
  f.page2 = { value: [message({ id: "foreign-message", conversationId: "different-thread" })] };
  await assert.rejects(read(f), /thread_scope_mismatch/);
  f.page2 = null;
  const request = f.request;
  f.request = async (route, opts) =>
    route.includes("sentitems")
      ? Promise.reject(new Error("provider_unavailable"))
      : request(route, opts);
  await assert.rejects(read(f), /provider_unavailable/);
});

test("attachments contribute to revision and incomplete source reads are held", async () => {
  const f = fixture();
  f.source.hasAttachments = true;
  f.messages = [structuredClone(f.source)];
  f.attachments = [
    { id: "attachment-1", name: "drawing.pdf", size: 100, contentType: "application/pdf" },
  ];
  const before = await read(f);
  f.attachments[0].size = 200;
  assert.notEqual((await read(f)).revision, before.revision);
  f.source.body.content = "Changed during pagination";
  await assert.rejects(read(f), /source_changed_during_read/);
});

test("draft creation uses the existing threaded writer with no model-supplied recipients or send", async () => {
  const f = fixture(),
    snapshot = await read(f);
  const result = await createPersonalReplyDraft(
    {
      mailbox,
      messageId,
      sourceRevision: snapshot.revision,
      operationId: "a".repeat(64),
      bodyText: "I have attached the relevant detail.\n\nPlease review.",
      to: ["evil@example.com"],
    },
    f,
  );
  assert.equal(result.sent, false);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(
    Object.keys(f.writes[0]).sort(),
    ["action", "bodyText", "from", "messageId", "operationId", "replyAll"].sort(),
  );
  assert.equal(f.writes[0].action, "reply_draft");
});

test("a user draft appearing immediately before provider write cancels creation", async () => {
  const f = fixture(),
    snapshot = await read(f);
  f.mutateBeforeWrite = () =>
    f.messages.push(message({ id: "just-created-user-draft", isDraft: true }));
  await assert.rejects(
    createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: snapshot.revision,
        operationId: "a".repeat(64),
        bodyText: "Proposed reply",
      },
      f,
    ),
    /source_superseded/,
  );
  assert.equal(f.writes.length, 0);
});

test("revocation and a stale source prevent draft writes", async () => {
  const f = fixture(),
    snapshot = await read(f);
  await assert.rejects(
    createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: "stale",
        operationId: "a".repeat(64),
        bodyText: "Proposed reply",
      },
      f,
    ),
    /source_superseded/,
  );
  f.mutateBeforeWrite = () => {
    f.active = false;
  };
  await assert.rejects(
    createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: snapshot.revision,
        operationId: "a".repeat(64),
        bodyText: "Proposed reply",
      },
      f,
    ),
    /revoked/,
  );
  assert.equal(f.writes.length, 0);
});

test("an unverified provider response is unknown, never successful", async () => {
  const f = fixture(),
    snapshot = await read(f);
  f.writeDraft = async () => ({ messageId: "possibly-created", isDraft: true, sent: false });
  await assert.rejects(
    createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: snapshot.revision,
        operationId: "a".repeat(64),
        bodyText: "Proposed reply",
      },
      f,
    ),
    /outcome_unknown/,
  );
});

test("a provider-created draft with the wrong thread or recipients remains unverified", async () => {
  for (const savedDraft of [
    { conversationId: "other-thread" },
    { toRecipients: [recipient("outsider@example.com")] },
    { bccRecipients: [recipient("outsider@example.com")] },
  ]) {
    const f = fixture(),
      snapshot = await read(f);
    f.savedDraft = savedDraft;
    await assert.rejects(
      createPersonalReplyDraft(
        {
          mailbox,
          messageId,
          sourceRevision: snapshot.revision,
          operationId: "e".repeat(64),
          bodyText: "Synthetic draft",
        },
        f,
      ),
      /thread_or_recipients_unverified/,
    );
    assert.equal(f.writes.length, 1);
  }
});

test("reads inline-only source attachment bytes under the original source revision", async () => {
  const f = fixture(),
    original = f.request;
  const bytes = Buffer.from("synthetic document");
  const metadata = {
    id: "attachment-1",
    name: "drawing.pdf",
    contentType: "application/pdf",
    size: bytes.length,
    isInline: true,
  };
  f.attachments = [metadata];
  f.request = async (route, options) =>
    route.endsWith("/attachments/attachment-1")
      ? {
          ...metadata,
          "@odata.type": "#microsoft.graph.fileAttachment",
          contentBytes: bytes.toString("base64"),
        }
      : original(route, options);
  const source = await readPersonalMailThread({ mailbox, messageId }, f);
  assert.equal(source.source.hasAttachments, false);
  assert.equal(source.attachments.length, 1);
  const read = await readPersonalMailAttachment(
    { mailbox, messageId, attachmentId: metadata.id, sourceRevision: source.revision },
    f,
  );
  assert.equal(read.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(read.contentBytes, bytes.toString("base64"));
  f.messages.push(message({ id: "user-draft-1", isDraft: true }));
  assert.equal(
    (
      await readPersonalMailAttachment(
        { mailbox, messageId, attachmentId: metadata.id, sourceRevision: source.revision },
        f,
      )
    ).sha256,
    read.sha256,
  );
  await assert.rejects(
    createPersonalReplyDraft(
      {
        mailbox,
        messageId,
        sourceRevision: source.revision,
        operationId: "f".repeat(64),
        bodyText: "Must not replace draft",
        replyAll: false,
      },
      f,
    ),
    /draft_source_superseded/,
  );
  assert.equal(f.writes.length, 0);
  await assert.rejects(
    readPersonalMailAttachment(
      { mailbox, messageId, attachmentId: "foreign-attachment", sourceRevision: source.revision },
      f,
    ),
    /attachment_unavailable/,
  );
});

test("refuses source changes during attachment download and oversized or non-file attachments", async () => {
  const f = fixture(),
    original = f.request;
  const metadata = {
    id: "attachment-1",
    name: "drawing.pdf",
    contentType: "application/pdf",
    size: 4,
    isInline: false,
  };
  f.attachments = [metadata];
  const source = await readPersonalMailThread({ mailbox, messageId }, f);
  const input = { mailbox, messageId, attachmentId: metadata.id, sourceRevision: source.revision };
  f.request = async (route, options) => {
    if (!route.endsWith("/attachments/attachment-1")) return original(route, options);
    f.active = false;
    return {
      ...metadata,
      "@odata.type": "#microsoft.graph.fileAttachment",
      contentBytes: "dGVzdA==",
    };
  };
  await assert.rejects(readPersonalMailAttachment(input, f), /revoked/);
  f.active = true;
  f.request = async (route, options) =>
    route.endsWith("/attachments/attachment-1")
      ? {
          ...metadata,
          "@odata.type": "#microsoft.graph.referenceAttachment",
          sourceUrl: "https://untrusted.test",
        }
      : original(route, options);
  await assert.rejects(readPersonalMailAttachment(input, f), /attachment_unavailable/);
  f.attachments = [{ ...metadata, size: 3 * 1024 * 1024 }];
  const oversized = await readPersonalMailThread({ mailbox, messageId }, f);
  await assert.rejects(
    readPersonalMailAttachment({ ...input, sourceRevision: oversized.revision }, f),
    /attachment_unavailable/,
  );
});

test("reads prior conversation attachments only under the current source custody", async () => {
  const f = fixture(),
    original = f.request,
    contextMessageId = "earlier-message";
  const prior = message({
    id: contextMessageId,
    receivedDateTime: "2026-11-01T10:00:00Z",
    hasAttachments: true,
  });
  f.messages.unshift(prior);
  const bytes = Buffer.from("revised terms");
  const metadata = {
    id: "prior-attachment",
    name: "side-letter.pdf",
    contentType: "application/pdf",
    size: bytes.length,
    isInline: false,
  };
  f.request = async (route, options) => {
    if (route.startsWith(`/me/messages/${contextMessageId}?`)) return structuredClone(prior);
    if (route.startsWith(`/me/messages/${contextMessageId}/attachments?`))
      return { value: [structuredClone(metadata)] };
    if (route === `/me/messages/${contextMessageId}/attachments/${metadata.id}`) {
      f.calls.push(route);
      return {
        ...metadata,
        "@odata.type": "#microsoft.graph.fileAttachment",
        contentBytes: bytes.toString("base64"),
      };
    }
    return original(route, options);
  };
  const source = await read(f),
    input = {
      mailbox,
      messageId,
      contextMessageId,
      attachmentId: metadata.id,
      sourceRevision: source.revision,
    };
  const result = await readPersonalMailAttachment(input, f);
  assert.equal(result.messageId, messageId);
  assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(f.writes.length, 0);
  await assert.rejects(
    readPersonalMailAttachment({ ...input, contextMessageId: "foreign-message" }, f),
    /context_unavailable/,
  );
  prior.conversationId = "foreign-conversation";
  await assert.rejects(
    readPersonalMailAttachment(input, f),
    /thread_scope_mismatch|context_changed/,
  );
});

test("a new reply during historical attachment download invalidates current source custody", async () => {
  const f = fixture(),
    original = f.request,
    contextMessageId = "earlier-message";
  const prior = message({
    id: contextMessageId,
    receivedDateTime: "2026-11-01T10:00:00Z",
    hasAttachments: true,
  });
  f.messages.unshift(prior);
  const metadata = {
    id: "prior-attachment",
    name: "side-letter.pdf",
    contentType: "application/pdf",
    size: 4,
    isInline: false,
  };
  f.request = async (route, options) => {
    if (route.startsWith(`/me/messages/${contextMessageId}?`)) return structuredClone(prior);
    if (route.startsWith(`/me/messages/${contextMessageId}/attachments?`))
      return { value: [metadata] };
    if (route.endsWith(`/attachments/${metadata.id}`)) {
      f.messages.push(message({ id: "new-incoming", receivedDateTime: "2026-11-09T00:00:00Z" }));
      return {
        ...metadata,
        "@odata.type": "#microsoft.graph.fileAttachment",
        contentBytes: "dGVzdA==",
      };
    }
    return original(route, options);
  };
  const source = await read(f);
  await assert.rejects(
    readPersonalMailAttachment(
      {
        mailbox,
        messageId,
        contextMessageId,
        attachmentId: metadata.id,
        sourceRevision: source.revision,
      },
      f,
    ),
    /source_superseded/,
  );
  assert.equal(f.writes.length, 0);
});
