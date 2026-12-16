import { createHash } from "node:crypto";
import { addressOf, bodyText } from "./cellect-mail.js";
import { personalMailReplyMime } from "./personal-mail-mime.js";

// Provider mechanics for the private preparation runner. This module has no
// scheduler, model, credential lookup or shared-mailbox fallback. Its caller
// supplies an owner-bound request function and rechecks enrollment per request.
export const PERSONAL_MAIL_PREFER = 'IdType="ImmutableId", outlook.body-content-type="text"';
const ID = /^[^/\s?#]{8,400}$/;
const MAILBOX = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const FIELDS =
  "id,conversationId,internetMessageId,receivedDateTime,sentDateTime,isDraft,from,sender,replyTo,toRecipients,ccRecipients,subject,body,hasAttachments,parentFolderId";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code) => {
  throw new Error(code);
};
const canonicalAddress = (value) =>
  typeof value === "string" && MAILBOX.test(value.trim()) ? value.trim().toLowerCase() : null;
const iso = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
const id = (value) =>
  ID.test(value ?? "") ? encodeURIComponent(value) : fail("personal_mail_invalid_provider_id");

function mailboxOwner(value) {
  const mailbox = canonicalAddress(value);
  if (!mailbox || mailbox !== value) fail("personal_mail_invalid_mailbox");
  return mailbox;
}

// A Graph nextLink is opaque but never a license to call an arbitrary URL,
// resource, user, version or endpoint with the connected owner's credential.
export function personalMailContinuation(value, expectedPath) {
  if (typeof value !== "string" || value.length > 16_384)
    fail("personal_mail_invalid_continuation");
  let url;
  try {
    url = new URL(value);
  } catch {
    fail("personal_mail_invalid_continuation");
  }
  // Graph emits OData key syntax even when the request used slash syntax.
  // Admit only the exact resource already selected by this adapter, then use
  // its canonical /me path with the opaque provider query left untouched.
  const paths = new Set([`/v1.0${expectedPath}`]);
  if (expectedPath === "/me/mailFolders/inbox/messages/delta")
    paths.add("/v1.0/me/mailFolders('inbox')/messages/delta");
  const attachmentPath = /^\/me\/messages\/([^/]+)\/attachments$/.exec(expectedPath);
  if (attachmentPath)
    paths.add(`/v1.0/me/messages('${attachmentPath[1].replace(/'/g, "''")}')/attachments`);
  if (
    url.origin !== "https://graph.microsoft.com" ||
    url.username ||
    url.password ||
    url.hash ||
    !paths.has(url.pathname) ||
    !url.search
  )
    fail("personal_mail_invalid_continuation");
  return expectedPath + url.search;
}

async function get(deps, resource) {
  await deps.assertCurrent();
  const result = await deps.request(resource, { headers: { Prefer: PERSONAL_MAIL_PREFER } });
  await deps.assertCurrent();
  return result;
}

async function collection(deps, resource, path, limit = 500) {
  const rows = [],
    seen = new Set();
  let next = resource;
  while (next) {
    if (seen.has(next)) fail("personal_mail_pagination_cycle");
    seen.add(next);
    const page = await get(deps, next);
    if (!Array.isArray(page?.value)) fail("personal_mail_invalid_collection");
    rows.push(...page.value);
    if (rows.length > limit || seen.size > 25) fail("personal_mail_thread_too_large");
    next = page["@odata.nextLink"] ? personalMailContinuation(page["@odata.nextLink"], path) : null;
  }
  return rows;
}

/** One page per Fi job. The caller atomically persists the candidate references
 * and cursor before advancing. No date filter: Graph caps filtered delta at
 * 5,000 messages. We apply the enrollment cutoff locally, including on updates.
 * A rejected/expired cursor is an explicit recovery event, never a reset that
 * silently skips mail or re-enrolls the user's historical inbox. */
export async function discoverPersonalMailPage({ mailbox, startedAt, cursor = null }, deps) {
  mailboxOwner(mailbox);
  const cutoff = iso(startedAt);
  if (!cutoff) fail("personal_mail_discovery_cutoff_required");
  const path = "/me/mailFolders/inbox/messages/delta";
  const resource = cursor
    ? personalMailContinuation(cursor, path)
    : `${path}?$select=id,conversationId,receivedDateTime,isDraft&$top=100`;
  const page = await get(deps, resource);
  if (!Array.isArray(page?.value)) fail("personal_mail_invalid_collection");
  const next = page["@odata.nextLink"],
    delta = page["@odata.deltaLink"];
  if (!!next === !!delta) fail("personal_mail_delta_cursor_required");
  personalMailContinuation(next ?? delta, path);
  const candidates = [],
    removed = [];
  for (const entry of page.value) {
    id(entry.id);
    if (entry["@removed"]) {
      removed.push(entry.id);
      continue;
    }
    // Some folder events omit message fields. Resolve them before advancing;
    // treating missing dates as old would permanently lose a real new message.
    const item =
      !iso(entry.receivedDateTime) || typeof entry.isDraft !== "boolean" || !entry.conversationId
        ? await get(
            deps,
            `/me/messages/${id(entry.id)}?$select=id,conversationId,receivedDateTime,isDraft`,
          )
        : entry;
    const receivedAt = iso(item.receivedDateTime);
    if (
      !receivedAt ||
      typeof item.isDraft !== "boolean" ||
      typeof item.conversationId !== "string" ||
      !item.conversationId ||
      item.id !== entry.id
    )
      fail("personal_mail_incomplete_discovery");
    if (!item.isDraft && receivedAt >= cutoff)
      candidates.push({ messageId: item.id, threadId: item.conversationId, receivedAt });
  }
  return { candidates, removed, cursor: next ?? delta, caughtUp: !!delta };
}

function recipients(value) {
  if (!Array.isArray(value) || value.length > 100) fail("personal_mail_invalid_recipients");
  return value.map(
    (item) => canonicalAddress(addressOf(item)) ?? fail("personal_mail_invalid_recipients"),
  );
}

function normalizeMessage(item) {
  id(item.id);
  const from = canonicalAddress(addressOf(item.from));
  const receivedAt = iso(item.receivedDateTime);
  if (
    !from ||
    !receivedAt ||
    typeof item.isDraft !== "boolean" ||
    typeof item.conversationId !== "string" ||
    typeof item.subject !== "string" ||
    typeof item.body?.content !== "string" ||
    !["text", "html"].includes(String(item.body.contentType).toLowerCase()) ||
    typeof item.hasAttachments !== "boolean"
  )
    fail("personal_mail_incomplete_thread");
  // Reject rather than ground a draft in an unnoticed truncated message.
  if (item.body.content.length > 80_000) fail("personal_mail_message_too_large");
  return {
    id: item.id,
    threadId: item.conversationId,
    internetMessageId: item.internetMessageId ?? null,
    receivedAt,
    sentAt: iso(item.sentDateTime),
    isDraft: item.isDraft,
    from,
    sender: canonicalAddress(addressOf(item.sender)),
    replyTo: recipients(item.replyTo ?? []),
    to: recipients(item.toRecipients ?? []),
    cc: recipients(item.ccRecipients ?? []),
    subject: item.subject,
    body: bodyText(item.body),
    hasAttachments: item.hasAttachments,
    parentFolderId: item.parentFolderId ?? null,
  };
}

/** Complete conversation across folders, not just Inbox. Sent and draft state
 * must be known before work is eligible. Read flags/changeKey are deliberately
 * excluded from source identity: reading a message is not a changed request. */
export async function readPersonalMailThread({ mailbox, messageId }, deps) {
  mailboxOwner(mailbox);
  const ownAddresses = new Set(deps.ownAddresses ?? [mailbox]);
  const source = normalizeMessage(
    await get(deps, `/me/messages/${id(messageId)}?$select=${FIELDS}`),
  );
  if (source.id !== messageId || source.isDraft) fail("personal_mail_source_not_incoming");
  const sent = await get(deps, "/me/mailFolders/sentitems?$select=id");
  if (!sent?.id) fail("personal_mail_sent_state_unavailable");
  const filter = encodeURIComponent(`conversationId eq '${source.threadId.replace(/'/g, "''")}'`);
  const raw = await collection(
    deps,
    `/me/messages?$filter=${filter}&$select=${FIELDS}&$top=100`,
    "/me/messages",
  );
  const messages = raw.map(normalizeMessage);
  if (
    messages.some((m) => m.threadId !== source.threadId) ||
    new Set(messages.map((m) => m.id)).size !== messages.length
  )
    fail("personal_mail_thread_scope_mismatch");
  const found = messages.find((m) => m.id === source.id);
  if (!found || hash(found) !== hash(source)) fail("personal_mail_source_changed_during_read");
  messages.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
  const incoming = messages.filter(
    (m) => !m.isDraft && m.parentFolderId !== sent.id && !ownAddresses.has(m.from),
  );
  // Graph's hasAttachments excludes inline-only attachments. Read metadata
  // explicitly so an attached drawing/image cannot disappear from grounding.
  const attachments = await collection(
    deps,
    `/me/messages/${id(messageId)}/attachments?$select=id,name,contentType,size,isInline,lastModifiedDateTime`,
    `/me/messages/${id(messageId)}/attachments`,
    100,
  );
  const attachmentRefs = attachments
    .map((a) => {
      if (
        typeof a.id !== "string" ||
        !a.id ||
        typeof a.name !== "string" ||
        !Number.isSafeInteger(a.size) ||
        a.size < 0
      )
        fail("personal_mail_attachment_metadata_unavailable");
      return {
        id: a.id,
        name: a.name,
        contentType: a.contentType ?? null,
        size: a.size,
        isInline: a.isInline === true,
        modifiedAt: a.lastModifiedDateTime ?? null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const replied = messages.some(
    (m) =>
      !m.isDraft &&
      (m.parentFolderId === sent.id || ownAddresses.has(m.from)) &&
      (m.sentAt ?? m.receivedAt) >= source.receivedAt,
  );
  const newerIncoming = incoming.some(
    (m) => m.id !== source.id && m.receivedAt >= source.receivedAt,
  );
  // Same-timestamp arrivals are ambiguous: suppress both until discovery can
  // resolve the latest source. Never choose a winner by provider-id sorting.
  const revision = `m365-source-v1-${hash({ mailbox, source, messages: messages.filter((m) => !m.isDraft), attachments: attachmentRefs })}`;
  return {
    mailbox,
    messageId,
    threadId: source.threadId,
    revision,
    source,
    messages,
    attachments: attachmentRefs,
    replied,
    newerIncoming,
    userDraftPresent: messages.some((m) => m.isDraft),
    eligible:
      !replied &&
      !newerIncoming &&
      !messages.some((m) => m.isDraft) &&
      incoming.some((m) => m.id === source.id),
  };
}

/** Read one file belonging to this exact own-mail source revision. No arbitrary
 * provider resource, shared mailbox, item attachment or remote URL is followed. */
export async function readPersonalMailAttachment(input, deps) {
  const {
    mailbox,
    messageId,
    attachmentId,
    sourceRevision,
    contextMessageId = messageId,
  } = { ...input };
  id(attachmentId);
  const before = await readPersonalMailThread({ mailbox, messageId }, deps);
  if (
    before.source.isDraft ||
    before.replied ||
    before.newerIncoming ||
    before.revision !== sourceRevision
  )
    fail("personal_mail_source_superseded");
  // Earlier attachments are research for the current eligible request. The
  // anchor still owns eligibility and must contain the selected non-draft
  // message; another conversation or an arbitrary provider ID is never read.
  const context = before.messages.find((m) => m.id === contextMessageId && !m.isDraft);
  if (!context || context.threadId !== before.threadId)
    fail("personal_mail_attachment_context_unavailable");
  const selected =
    contextMessageId === messageId
      ? before
      : await readPersonalMailThread({ mailbox, messageId: contextMessageId }, deps);
  if (selected.threadId !== before.threadId || hash(selected.source) !== hash(context))
    fail("personal_mail_attachment_context_changed");
  const metadata = selected.attachments.find((a) => a.id === attachmentId);
  if (!metadata || metadata.size <= 0 || metadata.size > 2 * 1024 * 1024)
    fail("personal_mail_attachment_unavailable");
  const file = await get(
    deps,
    `/me/messages/${id(contextMessageId)}/attachments/${id(attachmentId)}`,
  );
  if (
    file?.["@odata.type"] !== "#microsoft.graph.fileAttachment" ||
    file.id !== attachmentId ||
    file.name !== metadata.name ||
    file.contentType !== metadata.contentType ||
    (file.isInline === true) !== metadata.isInline ||
    file.size !== metadata.size ||
    typeof file.contentBytes !== "string" ||
    file.contentBytes.length > 2_800_000
  )
    fail("personal_mail_attachment_unavailable");
  const bytes = Buffer.from(file.contentBytes, "base64");
  if (
    !bytes.length ||
    bytes.length > 2 * 1024 * 1024 ||
    bytes.toString("base64") !== file.contentBytes
  )
    fail("personal_mail_attachment_unavailable");
  const after = await readPersonalMailThread({ mailbox, messageId }, deps);
  if (
    after.source.isDraft ||
    after.replied ||
    after.newerIncoming ||
    after.revision !== sourceRevision
  )
    fail("personal_mail_source_superseded");
  if (contextMessageId !== messageId) {
    const latestContext = await readPersonalMailThread(
      { mailbox, messageId: contextMessageId },
      deps,
    );
    if (latestContext.threadId !== before.threadId || latestContext.revision !== selected.revision)
      fail("personal_mail_attachment_context_changed");
  }
  await deps.assertCurrent();
  return {
    messageId,
    attachmentId,
    sourceRevision,
    name: metadata.name,
    contentType: metadata.contentType,
    contentBytes: file.contentBytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** This boundary exposes only creation of a threaded, unsent draft. No send,
 * overwrite or recipient expansion. Provider tools retain their durable
 * operation receipt; Fi retains the corresponding step receipt. */
export async function createPersonalReplyDraft(input, deps) {
  const {
    mailbox,
    messageId,
    sourceRevision,
    operationId,
    bodyText: proposedBody,
    replyAll = false,
  } = input;
  if (
    typeof proposedBody !== "string" ||
    !proposedBody.trim() ||
    proposedBody.length > 80_000 ||
    typeof replyAll !== "boolean" ||
    !/^[a-f0-9]{64}$/.test(operationId ?? "")
  )
    fail("personal_mail_invalid_draft");
  const snapshot = await readPersonalMailThread({ mailbox, messageId }, deps);
  if (snapshot.revision !== sourceRevision || !snapshot.eligible)
    fail("personal_mail_draft_source_superseded");
  const ownAddresses = new Set(deps.ownAddresses ?? [mailbox]);
  const addressedTo = [
    ...new Set(snapshot.source.to.filter((address) => ownAddresses.has(address))),
  ];
  const addressed = addressedTo.length
    ? addressedTo
    : [...new Set(snapshot.source.cc.filter((address) => ownAddresses.has(address)))];
  if (addressed.length > 1 && !addressed.includes(mailbox))
    fail("personal_mail_reply_sender_ambiguous");
  const sender = addressed.includes(mailbox) ? mailbox : (addressed[0] ?? mailbox);
  const replyTo = snapshot.source.replyTo.length ? snapshot.source.replyTo : [snapshot.source.from];
  const to = [...new Set(replyTo.filter((address) => !ownAddresses.has(address)))];
  const cc = [
    ...new Set(
      (replyAll ? [...snapshot.source.to, ...snapshot.source.cc] : []).filter(
        (address) => !ownAddresses.has(address) && !to.includes(address),
      ),
    ),
  ];
  const expected = [...new Set([...to, ...cc])].sort();
  const attachments = input.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.length > 10)
    fail("personal_mail_attachments_invalid");
  const mime = attachments.length
    ? personalMailReplyMime({
        mailbox: sender,
        to,
        cc,
        bodyText: proposedBody,
        attachments,
        operationId,
      })
    : undefined;
  await deps.assertCurrent();
  // Existing provider writer supplies explicit HTML and verifies From/content.
  // It chooses reply recipients from the provider thread, never model addresses.
  // beforeCreate is called immediately before the provider POST, never after
  // acceptance (the newly created draft would then correctly block new work).
  const result = await deps.writeDraft(
    {
      action: "reply_draft",
      messageId,
      operationId,
      bodyText: proposedBody,
      from: sender,
      replyAll,
    },
    async () => {
      await deps.assertCurrent();
      const current = await readPersonalMailThread({ mailbox, messageId }, deps);
      if (current.revision !== sourceRevision || !current.eligible)
        fail("personal_mail_draft_source_superseded");
    },
    mime,
  );
  if (
    result?.verified !== true ||
    result?.isDraft !== true ||
    result?.sent !== false ||
    !result?.messageId ||
    !result?.draftRevision
  )
    fail("personal_mail_draft_outcome_unknown");
  const saved = await get(
    deps,
    `/me/messages/${id(result.messageId)}?$select=id,conversationId,isDraft,from,toRecipients,ccRecipients,bccRecipients`,
  );
  const actual = [
    ...new Set([...recipients(saved.toRecipients ?? []), ...recipients(saved.ccRecipients ?? [])]),
  ].sort();
  if (
    saved.id !== result.messageId ||
    saved.conversationId !== snapshot.threadId ||
    saved.isDraft !== true ||
    canonicalAddress(addressOf(saved.from)) !== sender ||
    recipients(saved.bccRecipients ?? []).length ||
    !expected.length ||
    JSON.stringify(expected) !== JSON.stringify(actual)
  )
    fail("personal_mail_draft_thread_or_recipients_unverified");
  if (attachments.length) {
    const savedFiles = await collection(
      deps,
      `/me/messages/${id(result.messageId)}/attachments?$select=id,name,size,contentType,isInline`,
      `/me/messages/${id(result.messageId)}/attachments`,
      10,
    );
    if (savedFiles.length !== attachments.length)
      fail("personal_mail_draft_attachments_unverified");
    const remaining = [...attachments];
    for (const metadata of savedFiles) {
      const file = await get(
        deps,
        `/me/messages/${id(result.messageId)}/attachments/${id(metadata.id)}`,
      );
      if (
        file["@odata.type"] !== "#microsoft.graph.fileAttachment" ||
        typeof file.contentBytes !== "string" ||
        file.contentBytes.length > 2_800_000 ||
        file.isInline === true
      )
        fail("personal_mail_draft_attachments_unverified");
      const digest = createHash("sha256")
        .update(Buffer.from(file.contentBytes, "base64"))
        .digest("hex");
      const index = remaining.findIndex(
        (expected) =>
          expected.name === file.name &&
          expected.sha256 === digest &&
          expected.contentType.toLowerCase() === file.contentType?.toLowerCase(),
      );
      if (index < 0) fail("personal_mail_draft_attachments_unverified");
      remaining.splice(index, 1);
    }
  }
  return {
    messageId: result.messageId,
    draftRevision: result.draftRevision,
    webLink: result.webLink ?? null,
    verified: true,
    sent: false,
  };
}

const TRACE_BODY_LIMIT = 20_000;
const TRACE_SENT_LIMIT = 10;
const FOLDER_NAMES = ["drafts", "sentitems", "deleteditems"];
const TRACE_FIELDS =
  "id,conversationId,isDraft,parentFolderId,lastModifiedDateTime,sentDateTime,from,body";

/** Read-only outcome observation for one thread: where the draft Fi's agent created now is (by its immutable id),
 * and what the owner sent in that conversation since `sinceAt`. Graph GETs only; nothing is written, moved or
 * sent. Bodies are text, bounded, and go only to Fi's private trace record. The draft id is checked to belong to
 * the owner's own mailbox and the given conversation, so a tampered request reads nothing else. */
export async function tracePersonalMail({ mailbox, threadId, sinceAt, draftId = null }, deps) {
  mailboxOwner(mailbox);
  const since = iso(sinceAt) ?? fail("personal_mail_invalid_trace");
  if (typeof threadId !== "string" || !ID.test(threadId)) fail("personal_mail_invalid_trace");
  const ownAddresses = new Set(deps.ownAddresses ?? [mailbox]);
  const folders = new Map();
  for (const name of FOLDER_NAMES) {
    const folder = await get(deps, `/me/mailFolders/${name}?$select=id`);
    if (!folder?.id) fail("personal_mail_folder_unavailable");
    folders.set(folder.id, name);
  }
  const shape = (message) => ({
    id: message.id,
    location: folders.get(message.parentFolderId) ?? "other",
    isDraft: message.isDraft === true,
    lastModifiedAt: iso(message.lastModifiedDateTime),
    sentAt: iso(message.sentDateTime),
    body: bodyText(message.body ?? { content: "", contentType: "text" }).slice(0, TRACE_BODY_LIMIT),
  });
  let draft = null;
  if (draftId !== null) {
    try {
      const message = await get(deps, `/me/messages/${id(draftId)}?$select=${TRACE_FIELDS}`);
      if (
        message.id !== draftId ||
        message.conversationId !== threadId ||
        !ownAddresses.has(canonicalAddress(addressOf(message.from)))
      )
        fail("personal_mail_trace_scope_mismatch");
      draft = shape(message);
    } catch (error) {
      // A purged item answers 404; one in Deleted Items still reads, with its folder named.
      if (error?.status !== 404) throw error;
      draft = {
        id: draftId,
        location: "gone",
        isDraft: false,
        lastModifiedAt: null,
        sentAt: null,
        body: "",
      };
    }
  }
  const filter = encodeURIComponent(`conversationId eq '${threadId.replace(/'/g, "''")}'`);
  const page = await get(
    deps,
    `/me/mailFolders/sentitems/messages?$filter=${filter}&$select=${TRACE_FIELDS}&$top=50`,
  );
  if (!Array.isArray(page?.value)) fail("personal_mail_invalid_collection");
  const sent = page.value
    .filter(
      (message) =>
        message.isDraft !== true &&
        message.conversationId === threadId &&
        (iso(message.sentDateTime) ?? "") >= since &&
        ownAddresses.has(canonicalAddress(addressOf(message.from))),
    )
    .map(shape)
    .sort((a, b) => b.sentAt.localeCompare(a.sentAt) || a.id.localeCompare(b.id))
    .slice(0, TRACE_SENT_LIMIT);
  return {
    mailbox,
    observedAt: new Date().toISOString(),
    draft,
    sent,
    sentTruncated: !!page["@odata.nextLink"],
  };
}
