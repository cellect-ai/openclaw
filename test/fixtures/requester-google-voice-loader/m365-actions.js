import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { uploadAttachment, attachmentInput } from "./m365-attachments.js";

const ID = /^[^/\s]{8,400}$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const WRITE_ACTIONS = ["draft", "reply_draft", "update_draft", "send_draft", "attach", "mark_read", "move", "trash"];
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const escapeHtml = value => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function recipients(values, required = false) {
  if (values === undefined && !required) return undefined;
  if (!Array.isArray(values) || values.length > 50 || required && !values.length
      || values.some(value => typeof value !== "string" || !EMAIL.test(value))) throw new Error("Explicit valid recipient email addresses are required");
  return values.map(address => ({emailAddress: {address}}));
}

function fields(input, isNew) {
  if (input.bodyText !== undefined && input.bodyHtml !== undefined) throw new Error("Use bodyText or bodyHtml, not both");
  const message = {};
  if (input.subject !== undefined) {
    if (typeof input.subject !== "string" || !input.subject.trim() || input.subject.length > 500) throw new Error("A subject of 1–500 characters is required");
    message.subject = input.subject;
  } else if (isNew) throw new Error("subject is required for a new draft");
  if (input.bodyText !== undefined || input.bodyHtml !== undefined) {
    const content = input.bodyHtml ?? input.bodyText;
    if (typeof content !== "string" || !content.trim() || content.length > 80_000) throw new Error("A body of 1–80000 characters is required");
    const html = input.bodyHtml ?? input.bodyText.replace(/\r\n/g, "\n").split(/\n\s*\n/).map(block => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`).join("\n");
    message.body = {contentType: "html", content: html};
  } else if (isNew || input.action === "reply_draft") throw new Error("bodyText or bodyHtml is required");
  for (const [key, source] of [["toRecipients", "to"], ["ccRecipients", "cc"], ["bccRecipients", "bcc"]]) {
    const value = recipients(input[source], isNew && source === "to");
    if (value !== undefined) message[key] = value;
  }
  return message;
}

function id(value, label) {
  if (!ID.test(value ?? "")) throw new Error(`A valid ${label} is required`);
  return encodeURIComponent(value);
}

function messageResult(message) {
  return {messageId: message.id, changeKey: message.changeKey, isDraft: message.isDraft,
    webLink: message.webLink ?? null, from: message.from?.emailAddress?.address ?? null,
    to: (message.toRecipients ?? []).map(item => item.emailAddress.address),
    cc: (message.ccRecipients ?? []).map(item => item.emailAddress.address)};
}

async function draftState(request, root, draftId, expectedChangeKey) {
  if (typeof expectedChangeKey !== "string" || !expectedChangeKey) throw new Error("Read the draft's current changeKey before changing or sending it");
  const message = await request(`${root}/messages/${id(draftId, "draftId")}?$select=id,isDraft,changeKey,from,toRecipients,ccRecipients,bccRecipients,body,subject,webLink`);
  if (message.isDraft !== true || message.changeKey !== expectedChangeKey) throw new Error("Draft changed or is no longer unsent; read it again before acting");
  return message;
}

async function verifyDraft(request, root, draftId, expected, mailbox) {
  const saved = await request(`${root}/messages/${id(draftId, "draftId")}?$select=id,isDraft,changeKey,from,toRecipients,ccRecipients,bccRecipients,body,subject,webLink`);
  if (!saved.isDraft || saved.from?.emailAddress?.address?.toLowerCase() !== mailbox) throw new Error("Saved draft sender/state could not be verified; leave it unsent");
  if (expected.body && (saved.body?.contentType?.toLowerCase() !== "html"
      || !saved.body.content?.includes(expected.body.content))) throw new Error("Saved draft HTML formatting could not be verified; leave it unsent");
  if (expected.subject !== undefined && saved.subject !== expected.subject) throw new Error("Saved draft subject differs; leave it unsent");
  for (const key of ["toRecipients", "ccRecipients", "bccRecipients"]) {
    if (expected[key] && JSON.stringify((saved[key] ?? []).map(x => x.emailAddress.address.toLowerCase()).sort())
      !== JSON.stringify(expected[key].map(x => x.emailAddress.address.toLowerCase()).sort())) throw new Error("Saved draft recipients differ; leave it unsent");
  }
  return {...messageResult(saved), verified: true, sent: false};
}

/** Gateway-only mutation receipts. Pending means unknown, never retry a send. */
export async function mutateOnce(directory, principal, input, verify, perform) {
  if (typeof input.operationId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(input.operationId)) throw new Error("A stable operationId (16–100 letters, digits, _ or -) is required for this mutation");
  await verify();
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  const file = path.join(directory, `${hash([principal, input.operationId])}.json`);
  const fingerprint = hash(input);
  let handle;
  try { handle = await fs.open(file, "wx", 0o600); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const prior = JSON.parse(await fs.readFile(file, "utf8"));
    if (prior.fingerprint !== fingerprint) throw new Error("operationId was already used for different content");
    if (prior.status !== "completed") throw new Error("This operation may already have been applied; inspect the mailbox/draft before retrying. Do not issue another send.");
    await verify(); return {...prior.result, replayed: true};
  }
  try {
    await handle.writeFile(JSON.stringify({fingerprint, status: "pending", action: input.action, messageId: input.draftId ?? input.messageId ?? null}));
    await handle.sync();
  } finally {await handle.close();}
  // A provider/connection failure intentionally leaves pending custody. No
  // blind retry, state reset or automatic second send is allowed.
  const checkpoint = async progress => {
    const temporary = `${file}.pending-${randomUUID()}`;
    await fs.writeFile(temporary, JSON.stringify({fingerprint, status: "pending", action: input.action, ...progress}), {flag: "wx", mode: 0o600});
    await fs.rename(temporary, file);
  };
  const result = await perform(checkpoint);
  await verify();
  const temporary = `${file}.completed`;
  await fs.writeFile(temporary, JSON.stringify({fingerprint, status: "completed", result}), {flag: "wx", mode: 0o600});
  await fs.rename(temporary, file);
  return result;
}

export async function mailWrite({request, rawRequest, fetchUpload, verifyCurrent, root, mailbox, requester, config, input, audit}) {
  if (root !== "/me") throw new Error("Other-mailbox writes are not enabled; Superadmin cross-mailbox access remains read-only");
  if (typeof input.operationId !== "string" || !/^[A-Za-z0-9_-]{16,100}$/.test(input.operationId)) throw new Error("A stable operationId is required for this mailbox mutation");
  // Validate ordinary input before reserving any durable mutation identity.
  const message = ["draft", "reply_draft", "update_draft"].includes(input.action) ? fields(input, input.action === "draft") : null;
  if (input.action !== "draft") id(["update_draft", "attach", "send_draft"].includes(input.action) ? input.draftId : input.messageId, "message/draft id");
  if (input.action === "update_draft" && !Object.keys(message).length) throw new Error("No draft changes were supplied");
  if (input.replyAll !== undefined && typeof input.replyAll !== "boolean") throw new Error("replyAll must be true or false");
  if (input.action === "mark_read" && typeof input.isRead !== "boolean") throw new Error("isRead must be true or false");
  if (input.action === "move" && !/^(?:inbox|archive|deleteditems|[A-Za-z0-9_=-]{8,400})$/.test(input.destinationFolder ?? "")) throw new Error("A known destinationFolder id or inbox/archive/deleteditems is required");
  const file = input.action === "attach" ? await attachmentInput(request, rawRequest, root, input) : null;
  // Never persist attachment bytes or message bodies in the receipt.
  const receiptInput = file ? {...input, attachment: {name: file.name, size: file.bytes.length, sha256: file.sha256, contentType: file.contentType}} : input;
  return mutateOnce(path.join(path.dirname(config.m365Mail.auditLog), "m365-mail-operations"), [requester.email, mailbox], receiptInput, verifyCurrent, async checkpoint => {
    await audit({phase: "write-started", operationId: input.operationId});
    let result;
    if (["draft", "reply_draft"].includes(input.action)) {
      const route = input.action === "draft" ? `${root}/messages` : `${root}/messages/${id(input.messageId, "messageId")}/${input.replyAll ? "createReplyAll" : "createReply"}`;
      const created = await request(route, {method: "POST", body: input.action === "draft"
        ? {...message, from: {emailAddress: {address: mailbox}}} : {message}});
      await checkpoint({messageId: created.id, stage: "draft-created"});
      result = await verifyDraft(request, root, created.id, message, mailbox);
    } else if (["update_draft", "attach", "send_draft"].includes(input.action)) {
      const draft = await draftState(request, root, input.draftId, input.expectedChangeKey);
      const headers = draft["@odata.etag"] ? {"if-match": draft["@odata.etag"]} : {};
      if (input.action === "update_draft") {
        if (!Object.keys(message).length) throw new Error("No draft changes were supplied");
        await request(`${root}/messages/${id(draft.id, "draftId")}`, {method: "PATCH", headers, body: message});
        result = await verifyDraft(request, root, draft.id, message, mailbox);
      } else if (input.action === "attach") {
        const attachment = await uploadAttachment(request, rawRequest, fetchUpload, root, draft.id, file);
        const saved = await request(`${root}/messages/${id(draft.id, "draftId")}?$select=id,isDraft,changeKey,from,webLink,toRecipients,ccRecipients`);
        if (!saved.isDraft) throw new Error("Draft state changed while attaching; inspect it before sending");
        result = {...messageResult(saved), attachment, verified: true, sent: false};
      } else {
        if (draft.from?.emailAddress?.address?.toLowerCase() !== mailbox || !draft.toRecipients?.length) throw new Error("Draft sender/recipients are not verified; leave it unsent");
        const response = await rawRequest(`${root}/messages/${id(draft.id, "draftId")}/send`, {method: "POST", headers});
        if (response.status !== 202) throw new Error("Microsoft did not acknowledge this send; inspect Sent Items before retrying");
        await checkpoint({messageId: draft.id, stage: "send-accepted"});
        const sentFolder = await request(`${root}/mailFolders/sentitems?$select=id`);
        const saved = await request(`${root}/messages/${id(draft.id, "draftId")}?$select=id,isDraft,parentFolderId,sentDateTime,webLink`);
        const verified = saved.isDraft === false && Boolean(saved.sentDateTime) && saved.parentFolderId === sentFolder.id;
        result = {messageId: saved.id, accepted: true, sent: verified, verified,
          status: verified ? "verified-in-sent-items" : "accepted-awaiting-sent-items", webLink: saved.webLink ?? null};
      }
    } else if (input.action === "mark_read") {
      await request(`${root}/messages/${id(input.messageId, "messageId")}`, {method: "PATCH", body: {isRead: input.isRead}});
      const saved = await request(`${root}/messages/${id(input.messageId, "messageId")}?$select=id,isRead`);
      if (saved.isRead !== input.isRead) throw new Error("Read-state update could not be verified");
      result = {messageId: saved.id, isRead: saved.isRead, verified: true};
    } else if (["move", "trash"].includes(input.action)) {
      const destinationId = input.action === "trash" ? "deleteditems" : input.destinationFolder;
      const folder = await request(`${root}/mailFolders/${encodeURIComponent(destinationId)}?$select=id`);
      const moved = await request(`${root}/messages/${id(input.messageId, "messageId")}/move`, {method: "POST", body: {destinationId: folder.id}});
      const saved = await request(`${root}/messages/${id(moved.id, "moved messageId")}?$select=id,parentFolderId,webLink`);
      if (saved.parentFolderId !== folder.id) throw new Error("Move could not be verified");
      result = {messageId: saved.id, folderId: folder.id, verified: true, webLink: saved.webLink ?? null};
    } else throw new Error("Unsupported mailbox mutation");
    await audit({phase: "write-completed", operationId: input.operationId, messageId: result.messageId, verified: result.verified});
    return result;
  });
}
