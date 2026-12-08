import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { uploadAttachment, attachmentInput } from "./m365-attachments.js";

const ID = /^[^/\s]{8,400}$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const WRITE_ACTIONS = [
  "draft",
  "reply_draft",
  "update_draft",
  "send_draft",
  "attach",
  "mark_read",
  "move",
  "trash",
];
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical(value[key])]),
        )
      : value;
const hash = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
// Named references Exchange is known to decode, plus the Latin-1 letters of the European names Shape mails.
const NAMED_REFERENCES = {
  quot: '"',
  apos: "'",
  amp: "&",
  lt: "<",
  gt: ">",
  nbsp: "\u00a0",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201a",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bdquo: "\u201e",
  hellip: "\u2026",
  bull: "\u2022",
  middot: "\u00b7",
  laquo: "\u00ab",
  raquo: "\u00bb",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  sect: "\u00a7",
  para: "\u00b6",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  iexcl: "\u00a1",
  iquest: "\u00bf",
  szlig: "\u00df",
  aelig: "\u00e6",
  AElig: "\u00c6",
  oslash: "\u00f8",
  Oslash: "\u00d8",
};
// Exactly the HTML accented-letter entities: letters per mark, never invented names such as "ngrave".
for (const [suffix, mark, letters] of [
  ["acute", "\u0301", "aeiouyAEIOUY"],
  ["grave", "\u0300", "aeiouAEIOU"],
  ["circ", "\u0302", "aeiouAEIOU"],
  ["uml", "\u0308", "aeiouyAEIOUY"],
  ["tilde", "\u0303", "anoANO"],
  ["ring", "\u030a", "aA"],
  ["cedil", "\u0327", "cC"],
])
  for (const letter of letters)
    NAMED_REFERENCES[letter + suffix] = (letter + mark).normalize("NFC");
// The legacy all-caps spellings HTML still accepts.
for (const name of ["quot", "amp", "lt", "gt", "copy", "reg"])
  NAMED_REFERENCES[name.toUpperCase()] = NAMED_REFERENCES[name];
// HTML reads &#128;-&#159; as Windows-1252, the way Outlook writes them (&#150; is an en dash).
const C1 =
  "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
  "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";
const ESCAPED = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
// One canonical spelling for HTML text: every reference Exchange might decode becomes its character, and only &, <
// and > stay escaped, so a decoded "&lt;p&gt;" can never pass for markup. An unknown named reference stays as written.
function canonicalText(text) {
  return text.replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);|[&<>]/gi, (match, ref) => {
    if (ref === undefined) return ESCAPED[match];
    let char;
    if (ref[0] === "#") {
      const code =
        ref[1] === "x" || ref[1] === "X"
          ? Number.parseInt(ref.slice(2), 16)
          : Number.parseInt(ref.slice(1), 10);
      char =
        code >= 0x80 && code <= 0x9f
          ? C1[code - 0x80]
          : code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
            ? String.fromCodePoint(code)
            : undefined;
    } else char = Object.hasOwn(NAMED_REFERENCES, ref) ? NAMED_REFERENCES[ref] : undefined;
    return char === undefined ? match : (ESCAPED[char] ?? char);
  });
}
const escapeHtml = (value) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function recipients(values, required = false) {
  if (values === undefined && !required) return undefined;
  if (
    !Array.isArray(values) ||
    values.length > 50 ||
    (required && !values.length) ||
    values.some((value) => typeof value !== "string" || !EMAIL.test(value))
  )
    throw new Error("Explicit valid recipient email addresses are required");
  return values.map((address) => ({ emailAddress: { address } }));
}

function fields(input, isNew) {
  if (input.bodyText !== undefined && input.bodyHtml !== undefined)
    throw new Error("Use bodyText or bodyHtml, not both");
  const message = {};
  if (input.subject !== undefined) {
    if (typeof input.subject !== "string" || !input.subject.trim() || input.subject.length > 500)
      throw new Error("A subject of 1–500 characters is required");
    message.subject = input.subject;
  } else if (isNew) throw new Error("subject is required for a new draft");
  if (input.bodyText !== undefined || input.bodyHtml !== undefined) {
    const content = input.bodyHtml ?? input.bodyText;
    if (typeof content !== "string" || !content.trim() || content.length > 80_000)
      throw new Error("A body of 1–80000 characters is required");
    const html =
      input.bodyHtml ??
      input.bodyText
        .replace(/\r\n/g, "\n")
        .split(/\n\s*\n/)
        .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
        .join("\n");
    message.body = { contentType: "html", content: html };
  } else if (isNew || input.action === "reply_draft")
    throw new Error("bodyText or bodyHtml is required");
  for (const [key, source] of [
    ["toRecipients", "to"],
    ["ccRecipients", "cc"],
    ["bccRecipients", "bcc"],
  ]) {
    const value = recipients(input[source], isNew && source === "to");
    if (value !== undefined) message[key] = value;
  }
  return message;
}

function id(value, label) {
  if (!ID.test(value ?? "")) throw new Error(`A valid ${label} is required`);
  return encodeURIComponent(value);
}

// A revision is not an OAuth/provider credential. Keep the native changeKey
// inside the gateway; bind the public, nonsecret digest to mailbox and message.
export function draftRevision(message, mailbox) {
  if (!message.id || typeof message.changeKey !== "string" || !message.changeKey) return null;
  return `draft-v1-${hash([mailbox.toLowerCase(), message.id, message.changeKey])}`;
}

function messageResult(message, mailbox) {
  return {
    messageId: message.id,
    draftRevision: draftRevision(message, mailbox),
    isDraft: message.isDraft,
    webLink: message.webLink ?? null,
    from: message.from?.emailAddress?.address ?? null,
    to: (message.toRecipients ?? []).map((item) => item.emailAddress.address),
    cc: (message.ccRecipients ?? []).map((item) => item.emailAddress.address),
  };
}

async function draftState(request, root, draftId, input, mailbox) {
  if (!input.expectedRevision && !input.expectedChangeKey)
    throw new Error("Read the draft's current draftRevision before changing or sending it");
  const message = await request(
    `${root}/messages/${id(draftId, "draftId")}?$select=id,isDraft,changeKey,from,toRecipients,ccRecipients,bccRecipients,body,subject,webLink`,
  );
  const matches =
    input.expectedRevision !== undefined
      ? /^draft-v1-[a-f0-9]{64}$/.test(input.expectedRevision) &&
        input.expectedRevision === draftRevision(message, mailbox)
      : typeof input.expectedChangeKey === "string" &&
        message.changeKey === input.expectedChangeKey;
  if (message.isDraft !== true || !matches)
    throw new Error("Draft changed or is no longer unsent; read it again before acting");
  return message;
}

async function verifyDraft(request, root, draftId, expected, mailbox, sender = mailbox) {
  const saved = await request(
    `${root}/messages/${id(draftId, "draftId")}?$select=id,isDraft,changeKey,from,toRecipients,ccRecipients,bccRecipients,body,subject,webLink`,
  );
  if (!saved.isDraft || saved.from?.emailAddress?.address?.toLowerCase() !== sender)
    throw new Error("Saved draft sender/state could not be verified; leave it unsent");
  // Exchange reflows the whitespace between tags it saves ("</p>\n<p>" comes back "</p><p>") and rewrites character
  // references in text as the characters they stand for ("&quot;" -> '"', "&ndash;" -> "–"); neither is content.
  // Decode first, then drop only ASCII whitespace between tags, so a decoded no-break space is kept on both sides.
  // A tag never contains "<", which also keeps the split linear on a body full of stray "<".
  const markup = (html) =>
    html
      .split(/(<[^<>]*>)/g)
      .map((part, index) => (index % 2 ? part : canonicalText(part)))
      .join("")
      .replace(/>[ \t\r\n\f]+</g, "><");
  if (
    expected.body &&
    (saved.body?.contentType?.toLowerCase() !== "html" ||
      typeof saved.body.content !== "string" ||
      !markup(saved.body.content).includes(markup(expected.body.content)))
  )
    throw new Error("Saved draft HTML formatting could not be verified; leave it unsent");
  if (expected.subject !== undefined && saved.subject !== expected.subject)
    throw new Error("Saved draft subject differs; leave it unsent");
  for (const key of ["toRecipients", "ccRecipients", "bccRecipients"]) {
    if (
      expected[key] &&
      JSON.stringify((saved[key] ?? []).map((x) => x.emailAddress.address.toLowerCase()).sort()) !==
        JSON.stringify(expected[key].map((x) => x.emailAddress.address.toLowerCase()).sort())
    )
      throw new Error("Saved draft recipients differ; leave it unsent");
  }
  return { ...messageResult(saved, mailbox), verified: true, sent: false };
}

async function verifiedSender(request, mailbox, sender) {
  if (typeof sender !== "string" || !EMAIL.test(sender))
    throw new Error("A valid From email address is required");
  sender = sender.toLowerCase();
  if (sender === mailbox) return sender;
  const profile = await request("/me?$select=mail,userPrincipalName,proxyAddresses");
  if (![profile.mail, profile.userPrincipalName].some((value) => value?.toLowerCase() === mailbox))
    throw new Error("Microsoft account ownership changed during sender verification");
  const aliases = (profile.proxyAddresses ?? [])
    .filter((value) => typeof value === "string" && /^smtp:/i.test(value))
    .map((value) => value.slice(5).toLowerCase());
  // otherMails is contact information, not authority to send as an address.
  if (sender !== profile.mail?.toLowerCase() && !aliases.includes(sender))
    throw new Error("From address is not a provider-verified SMTP alias of your connected mailbox");
  return sender;
}

/** Gateway-only mutation receipts. Pending means unknown, never retry a send. */
export async function mutateOnce(directory, principal, input, verify, perform) {
  if (typeof input.operationId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(input.operationId))
    throw new Error(
      "A stable operationId (16–100 letters, digits, _ or -) is required for this mutation",
    );
  await verify();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${hash([principal, input.operationId])}.json`);
  const fingerprint = hash(input);
  let handle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const prior = JSON.parse(await fs.readFile(file, "utf8"));
    if (prior.fingerprint !== fingerprint)
      throw new Error("operationId was already used for different content");
    if (prior.status !== "completed") {
      if (input.action === "calendar_create") {
        const target =
          typeof prior.eventId === "string" && ID.test(prior.eventId)
            ? `calendar_read with eventId ${prior.eventId}`
            : "calendar_events for the requested time window";
        throw new Error(
          `The calendar entry may already have been created; inspect it using ${target}. Do not create another entry.`,
        );
      }
      throw new Error(
        "This operation may already have been applied; inspect the mailbox/draft before retrying. Do not issue another send.",
      );
    }
    await verify();
    return { ...prior.result, replayed: true };
  }
  try {
    await handle.writeFile(
      JSON.stringify({
        fingerprint,
        status: "pending",
        action: input.action,
        sourceMessageId: input.messageId ?? null,
        messageId: input.draftId ?? input.messageId ?? null,
      }),
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  // A provider/connection failure intentionally leaves pending custody. No
  // blind retry, state reset or automatic second send is allowed.
  const checkpoint = async (progress) => {
    const temporary = `${file}.pending-${randomUUID()}`;
    await fs.writeFile(
      temporary,
      JSON.stringify({
        fingerprint,
        status: "pending",
        action: input.action,
        sourceMessageId: input.messageId ?? null,
        ...progress,
      }),
      { flag: "wx", mode: 0o600 },
    );
    await fs.rename(temporary, file);
  };
  const result = await perform(checkpoint);
  await verify();
  const temporary = `${file}.completed`;
  await fs.writeFile(
    temporary,
    JSON.stringify({
      fingerprint,
      status: "completed",
      action: input.action,
      sourceMessageId: input.messageId ?? null,
      result,
    }),
    { flag: "wx", mode: 0o600 },
  );
  await fs.rename(temporary, file);
  return result;
}

/** Read-only custody lookup. Callers must revalidate the owning requester;
 * this function never clears pending state or retries a provider operation. */
export async function readMailMutationReceipt(directory, principal, operationId) {
  if (typeof operationId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(operationId))
    throw new Error("Invalid operation identity");
  const file = path.join(directory, `${hash([principal, operationId])}.json`);
  try {
    const raw = await fs.readFile(file, "utf8");
    if (Buffer.byteLength(raw) > 65_536) throw new Error("Mail operation receipt is invalid");
    const receipt = JSON.parse(raw);
    if (
      !["pending", "completed"].includes(receipt.status) ||
      !/^[a-f0-9]{64}$/.test(receipt.fingerprint ?? "")
    )
      throw new Error("Mail operation receipt is invalid");
    return receipt;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function mailWrite({
  request,
  rawRequest,
  fetchUpload,
  verifyCurrent,
  root,
  mailbox,
  primaryMailbox = mailbox,
  requester,
  config,
  input,
  audit,
  replyMime,
  resolveExternalAttachment,
}) {
  if (root !== "/me" && root !== `/users/${encodeURIComponent(mailbox)}`)
    throw new Error("Mailbox route does not match the selected mailbox");
  if (typeof input.operationId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(input.operationId))
    throw new Error("A stable operationId is required for this mailbox mutation");
  // Validate ordinary input before reserving any durable mutation identity.
  const message = ["draft", "reply_draft", "update_draft"].includes(input.action)
    ? fields(input, input.action === "draft")
    : null;
  // Host-only MIME payload for atomic private reply attachments. Interactive
  // tool input never supplies this option. It grants no send/update operation.
  if (
    replyMime !== undefined &&
    (input.action !== "reply_draft" ||
      root !== "/me" ||
      typeof replyMime !== "string" ||
      replyMime.length > 4_000_000)
  )
    throw new Error("Invalid private reply MIME");
  if (input.from !== undefined && !message)
    throw new Error(
      "Set From when creating or updating a draft, then read it before attaching or sending",
    );
  if (input.from !== undefined)
    message.from = {
      emailAddress: { address: await verifiedSender(request, mailbox, input.from) },
    };
  if (input.action !== "draft")
    id(
      ["update_draft", "attach", "send_draft"].includes(input.action)
        ? input.draftId
        : input.messageId,
      "message/draft id",
    );
  if (input.action === "update_draft" && !Object.keys(message).length)
    throw new Error("No draft changes were supplied");
  if (input.replyAll !== undefined && typeof input.replyAll !== "boolean")
    throw new Error("replyAll must be true or false");
  if (input.action === "mark_read" && typeof input.isRead !== "boolean")
    throw new Error("isRead must be true or false");
  if (
    input.action === "move" &&
    !/^(?:inbox|archive|deleteditems|[A-Za-z0-9_=-]{8,400})$/.test(input.destinationFolder ?? "")
  )
    throw new Error("A known destinationFolder id or inbox/archive/deleteditems is required");
  const file =
    input.action === "attach"
      ? await attachmentInput(request, rawRequest, root, input, { resolveExternalAttachment })
      : null;
  // Never persist attachment bytes or message bodies in the receipt.
  const receiptInput = file
    ? {
        ...input,
        attachment: {
          name: file.name,
          size: file.bytes.length,
          sha256: file.sha256,
          contentType: file.contentType,
        },
      }
    : replyMime === undefined
      ? input
      : { ...input, replyMimeSha256: createHash("sha256").update(replyMime).digest("hex") };
  return mutateOnce(
    path.join(path.dirname(config.m365Mail.auditLog), "m365-mail-operations"),
    [requester.email, mailbox],
    receiptInput,
    verifyCurrent,
    async (checkpoint) => {
      await audit({ phase: "write-started", operationId: input.operationId });
      let result;
      if (["draft", "reply_draft"].includes(input.action)) {
        const sender = message.from?.emailAddress.address ?? primaryMailbox;
        message.from = { emailAddress: { address: sender } };
        const route =
          input.action === "draft"
            ? `${root}/messages`
            : `${root}/messages/${id(input.messageId, "messageId")}/${input.replyAll ? "createReplyAll" : "createReply"}`;
        const created = await request(
          route,
          replyMime === undefined
            ? { method: "POST", body: input.action === "draft" ? message : { message } }
            : { method: "POST", headers: { "content-type": "text/plain" }, rawBody: replyMime },
        );
        await checkpoint({ messageId: created.id, stage: "draft-created" });
        result = await verifyDraft(request, root, created.id, message, mailbox, sender);
      } else if (["update_draft", "attach", "send_draft"].includes(input.action)) {
        const draft = await draftState(request, root, input.draftId, input, mailbox);
        const sender = await verifiedSender(
          request,
          mailbox,
          message?.from?.emailAddress.address ?? draft.from?.emailAddress?.address,
        );
        const headers = draft["@odata.etag"] ? { "if-match": draft["@odata.etag"] } : {};
        if (input.action === "update_draft") {
          if (!Object.keys(message).length) throw new Error("No draft changes were supplied");
          await request(`${root}/messages/${id(draft.id, "draftId")}`, {
            method: "PATCH",
            headers,
            body: message,
          });
          result = await verifyDraft(request, root, draft.id, message, mailbox, sender);
        } else if (input.action === "attach") {
          const attachment = await uploadAttachment(
            request,
            rawRequest,
            fetchUpload,
            root,
            draft.id,
            file,
            headers,
          );
          const saved = await request(
            `${root}/messages/${id(draft.id, "draftId")}?$select=id,isDraft,changeKey,from,webLink,toRecipients,ccRecipients`,
          );
          if (!saved.isDraft || saved.from?.emailAddress?.address?.toLowerCase() !== sender)
            throw new Error(
              "Draft sender/state changed while attaching; inspect it before sending",
            );
          result = { ...messageResult(saved, mailbox), attachment, verified: true, sent: false };
        } else {
          if (!draft.toRecipients?.length)
            throw new Error("Draft sender/recipients are not verified; leave it unsent");
          const response = await rawRequest(`${root}/messages/${id(draft.id, "draftId")}/send`, {
            method: "POST",
            headers,
          });
          if (response.status !== 202)
            throw new Error(
              "Microsoft did not acknowledge this send; inspect Sent Items before retrying",
            );
          await checkpoint({ messageId: draft.id, stage: "send-accepted" });
          const sentFolder = await request(`${root}/mailFolders/sentitems?$select=id`);
          const saved = await request(
            `${root}/messages/${id(draft.id, "draftId")}?$select=id,isDraft,parentFolderId,sentDateTime,webLink,from`,
          );
          const actualFrom = saved.from?.emailAddress?.address?.toLowerCase() ?? null;
          const senderVerified = actualFrom === sender;
          const verified =
            saved.isDraft === false &&
            Boolean(saved.sentDateTime) &&
            saved.parentFolderId === sentFolder.id &&
            senderVerified;
          result = {
            messageId: saved.id,
            accepted: true,
            sent: verified,
            verified,
            expectedFrom: sender,
            actualFrom,
            senderVerified,
            status:
              !senderVerified && actualFrom
                ? "accepted-sender-mismatch-do-not-resend"
                : verified
                  ? "verified-in-sent-items"
                  : "accepted-awaiting-sent-items",
            webLink: saved.webLink ?? null,
          };
        }
      } else if (input.action === "mark_read") {
        await request(`${root}/messages/${id(input.messageId, "messageId")}`, {
          method: "PATCH",
          body: { isRead: input.isRead },
        });
        const saved = await request(
          `${root}/messages/${id(input.messageId, "messageId")}?$select=id,isRead`,
        );
        if (saved.isRead !== input.isRead)
          throw new Error("Read-state update could not be verified");
        result = { messageId: saved.id, isRead: saved.isRead, verified: true };
      } else if (["move", "trash"].includes(input.action)) {
        const destinationId = input.action === "trash" ? "deleteditems" : input.destinationFolder;
        const folder = await request(
          `${root}/mailFolders/${encodeURIComponent(destinationId)}?$select=id`,
        );
        const moved = await request(`${root}/messages/${id(input.messageId, "messageId")}/move`, {
          method: "POST",
          body: { destinationId: folder.id },
        });
        const saved = await request(
          `${root}/messages/${id(moved.id, "moved messageId")}?$select=id,parentFolderId,webLink`,
        );
        if (saved.parentFolderId !== folder.id) throw new Error("Move could not be verified");
        result = {
          messageId: saved.id,
          folderId: folder.id,
          verified: true,
          webLink: saved.webLink ?? null,
        };
      } else throw new Error("Unsupported mailbox mutation");
      await audit({
        phase: "write-completed",
        operationId: input.operationId,
        messageId: result.messageId,
        verified: result.verified,
      });
      return result;
    },
  );
}
