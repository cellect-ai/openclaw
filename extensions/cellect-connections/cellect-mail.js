// Read-only Microsoft 365 mail for the Cellect superadmin.
//
// The token cache belongs to the personal agent and can send. Refresh keeps
// that cache's existing scopes so the personal agent keeps working. This
// module only issues Graph GET. The sandbox does not receive the cache; the
// gateway process reads it. The mailbox is pinned in config. Tool arguments
// cannot choose another inbox.

import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const GRAPH = "https://graph.microsoft.com/v1.0";
const MAX_BODY_CHARS = 80_000;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const AUDIENCE =
  "This mailbox is alex@cellect.ai. Share its contents only with Alex. In a shared conversation, do not disclose the message; answer Alex directly.";

const MESSAGE_ID = /^[^/\s]{8,400}$/;
const INTERNET_ID = /^<[^<>\s]+@[^<>\s]+>$/;

export class CellectMailRefusal extends Error {}

const MailSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["search", "read"] },
    query: {
      type: "string",
      maxLength: 300,
      description:
        "Search words for alex@cellect.ai. Used when the message id was not handed over.",
    },
    internetMessageId: {
      type: "string",
      maxLength: 998,
      description: "The RFC 822 id from context.mailBridge, including angle brackets.",
    },
    messageId: {
      type: "string",
      maxLength: 400,
      description: "Graph id returned by an earlier cellect_mail search.",
    },
    maxResults: { type: "integer", minimum: 1, maximum: 15 },
  },
};

export function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], details: payload };
}

export async function audit(file, entry) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, {
    mode: 0o600,
  });
}

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (original, entity) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    if (!entity.startsWith("#")) return named[entity.toLowerCase()] ?? original;
    const code =
      entity[1].toLowerCase() === "x"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code)
      : original;
  });
}

function htmlToText(html) {
  // Keep link targets outside the tag-stripping pass: a document label without
  // its href is not enough to retrieve the referenced file.
  const links = [];
  const text = html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_anchor, attributes, label) => {
      const target = attributes.match(
        /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/i,
      );
      if (!target) return label;
      let url;
      try {
        url = new URL(decodeEntities(target[1] ?? target[2] ?? target[3]).trim());
      } catch {
        return label;
      }
      if (!["https:", "http:", "mailto:"].includes(url.protocol)) return label;
      // Private-use sentinels are removed from the source first in bodyText.
      const key = String.fromCharCode(0xe000) + links.length + String.fromCharCode(0xe001);
      links.push(url.href);
      return label.replace(/<[^>]+>/g, "").trim() ? label + " (" + key + ")" : key;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/\ue000(\d+)\ue001/g, (_key, index) => links[Number(index)] ?? "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function bodyText(body) {
  const content = String(body?.content ?? "");
  const text =
    String(body?.contentType ?? "").toLowerCase() === "html"
      ? htmlToText(content.replace(/[\ue000\ue001]/g, ""))
      : content.trim();
  return text.slice(0, MAX_BODY_CHARS);
}

export function addressOf(recipient) {
  return recipient?.emailAddress?.address ?? "";
}

async function withLock(lockPath, fn) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, "wx");
      try {
        return await fn();
      } finally {
        await handle.close();
        await fs.rm(lockPath, { force: true });
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new CellectMailRefusal("Cellect mail token cache is busy");
}

export function openCache(raw, key) {
  const envelope = JSON.parse(raw);
  if (
    envelope._cacheEnvelope === true &&
    typeof envelope.data === "string" &&
    envelope.v === undefined
  ) {
    return { cache: JSON.parse(envelope.data), key: null };
  }
  if (!key || envelope.v !== 2 || envelope.alg !== "A256GCM") {
    throw new CellectMailRefusal("Cellect mail sign-in is missing");
  }
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from("ms365:v2:A256GCM:token-cache"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, "base64")),
    decipher.final(),
  ]).toString("utf8");
  const wrapped = JSON.parse(plain);
  return { cache: JSON.parse(wrapped.data), key };
}

export function sealCache(cache, key, savedAt) {
  if (!key) {
    return JSON.stringify({ _cacheEnvelope: true, data: JSON.stringify(cache), savedAt });
  }
  const plain = JSON.stringify({ _cacheEnvelope: true, data: JSON.stringify(cache), savedAt });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("ms365:v2:A256GCM:token-cache"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return JSON.stringify({
    _cacheEnvelope: true,
    v: 2,
    alg: "A256GCM",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: ciphertext.toString("base64"),
  });
}

export async function graphToken(mail, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now();
  return withLock(`${mail.tokenCachePath}.lock`, async () => {
    let key = null;
    try {
      key = Buffer.from(
        (
          await fs.readFile(path.join(path.dirname(mail.tokenCachePath), ".cache-key"), "utf8")
        ).trim(),
        "base64",
      );
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const opened = openCache(await fs.readFile(mail.tokenCachePath, "utf8"), key);
    const cache = opened.cache;
    const access = Object.values(cache.AccessToken ?? {}).find(
      (entry) =>
        entry.client_id === mail.clientId && String(entry.target ?? "").includes("Mail.Read"),
    );
    const refresh = Object.values(cache.RefreshToken ?? {}).find(
      (entry) => entry.client_id === mail.clientId,
    );
    if (!access?.secret || !refresh?.secret)
      throw new CellectMailRefusal("Cellect mail sign-in is missing");
    if (Number(access.expires_on) * 1000 > now + 60_000) return access.secret;

    const body = new URLSearchParams({
      client_id: mail.clientId,
      grant_type: "refresh_token",
      refresh_token: refresh.secret,
      scope: String(access.target),
    });
    const response = await fetchImpl(
      `https://login.microsoftonline.com/${encodeURIComponent(mail.tenantId)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) throw new CellectMailRefusal("Cellect mail sign-in expired");
    const token = await response.json();
    if (!token.access_token) throw new CellectMailRefusal("Cellect mail sign-in expired");
    const issued = Math.floor(now / 1000);
    access.secret = token.access_token;
    access.expires_on = String(issued + Number(token.expires_in || 3600));
    access.cached_at = String(issued);
    if (token.refresh_token) refresh.secret = token.refresh_token;
    const tmp = `${mail.tokenCachePath}.tmp`;
    await fs.writeFile(tmp, sealCache(cache, opened.key, now), { mode: 0o600 });
    await fs.rename(tmp, mail.tokenCachePath);
    return token.access_token;
  });
}

export async function graphGet(mail, token, resource, fetchImpl, headers = {}) {
  const response = await fetchImpl(`${GRAPH}${resource}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...headers },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) throw new CellectMailRefusal("Cellect mail sign-in was refused");
  if (!response.ok) throw new CellectMailRefusal(`Cellect mail read failed (${response.status})`);
  return response.json();
}

function runPython(script, file) {
  return new Promise((resolve) => {
    execFile(
      "python3",
      ["-c", script, file],
      { timeout: 20_000, maxBuffer: 2_000_000 },
      (error, stdout) => {
        resolve(error ? "" : String(stdout).slice(0, MAX_BODY_CHARS));
      },
    );
  });
}

const DOCX_SCRIPT = `
import html, re, sys, zipfile
xml = zipfile.ZipFile(sys.argv[1]).read("word/document.xml").decode("utf-8", "replace")
xml = re.sub(r"</w:p>", "\\n", xml)
xml = re.sub(r"<[^>]+>", "", xml)
print(html.unescape(xml)[:120000])
`;

const PDF_SCRIPT = `
import re, sys, zlib
data = open(sys.argv[1], "rb").read()
parts = []
for match in re.finditer(rb"stream\\r?\\n(.*?)\\r?\\nendstream", data, re.S):
    raw = match.group(1)
    try:
        raw = zlib.decompress(raw)
    except Exception:
        pass
    parts.append(raw)
blob = b"\\n".join(parts)
out = []
for token in re.findall(rb"\\((?:\\\\.|[^\\\\)])*\\)", blob):
    text = token[1:-1].replace(b"\\\\n", b"\\n").replace(b"\\\\(", b"(").replace(b"\\\\)", b")").replace(b"\\\\\\\\", b"\\\\")
    if text.strip():
        out.append(text.decode("latin1", "replace"))
print("\\n".join(out)[:120000])
`;

async function attachmentText(bytes, name, contentType) {
  const lower = name.toLowerCase();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const file = path.join(tempDir, "attachment");
  try {
    await fs.writeFile(file, bytes);
    if (lower.endsWith(".docx") || contentType.includes("wordprocessingml"))
      return runPython(DOCX_SCRIPT, file);
    if (lower.endsWith(".pdf") || contentType === "application/pdf")
      return runPython(PDF_SCRIPT, file);
    if (
      contentType.startsWith("text/") ||
      lower.endsWith(".txt") ||
      lower.endsWith(".csv") ||
      lower.endsWith(".md")
    ) {
      return bytes.toString("utf8").slice(0, MAX_BODY_CHARS);
    }
    return "";
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

export async function readAttachments(mail, token, messageId, fetchImpl) {
  const listed = await graphGet(
    mail,
    token,
    `/users/${encodeURIComponent(mail.mailbox)}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline`,
    fetchImpl,
  );
  const files = [];
  for (const item of listed.value ?? []) {
    if (files.length >= MAX_ATTACHMENTS) break;
    if (item.isInline && Number(item.size ?? 0) < 40_000) continue;
    const entry = {
      name: String(item.name ?? ""),
      contentType: String(item.contentType ?? ""),
      size: Number(item.size ?? 0),
      text: "",
    };
    if (!MESSAGE_ID.test(String(item.id ?? "")) || entry.size > MAX_ATTACHMENT_BYTES) {
      files.push(entry);
      continue;
    }
    const full = await graphGet(
      mail,
      token,
      `/users/${encodeURIComponent(mail.mailbox)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(item.id)}`,
      fetchImpl,
    );
    const encoded = String(full.contentBytes ?? "");
    if (encoded && encoded.length <= MAX_ATTACHMENT_BYTES * 2) {
      entry.text = await attachmentText(
        Buffer.from(encoded, "base64"),
        entry.name,
        entry.contentType,
      );
    }
    files.push(entry);
  }
  return files;
}

export function createCellectMailTool(api, context, deps = {}) {
  const resolveInvocation = deps.resolveInvocation;
  if (typeof resolveInvocation !== "function")
    throw new Error("cellect_mail requires an identity resolver");
  return {
    name: "cellect_mail",
    label: "Cellect mail",
    description:
      "Search and read alex@cellect.ai, including attachment text when it can be extracted. " +
      "Read-only: there is no send, move, or delete. The mailbox is pinned; do not pass one. " +
      "When context.mailBridge.mailbox is alex@cellect.ai, read context.mailBridge.internetMessageId. " +
      "Shape Google mail stays on requester_gmail. " +
      AUDIENCE,
    parameters: MailSchema,
    async execute(_toolCallId, raw) {
      const input = raw ?? {};
      const config = deps.getConfig?.() ?? deps.config;
      const mail = config?.cellectMail;
      if (!mail?.mailbox) throw new CellectMailRefusal("Cellect mail is not configured");
      if (context.agentId !== "cellect-main")
        throw new CellectMailRefusal("Cellect mail is only on the superadmin");
      const verifyOwner = async () => {
        const requester = await resolveInvocation(api, config, context, undefined, "read", deps);
        // Legacy resolver proofs carry the linked Slack ID. Own-account Fi
        // proofs instead carry the verified primary email, not a Slack ID.
        // Accept only the pinned owner, never their aliases or a target mailbox.
        const verifiedPrimaryOwner =
          context.messageChannel === "matrix" &&
          requester.sender === mail.mailbox &&
          requester.crossMailbox === false &&
          requester.accountProfile?.primaryEmail === mail.mailbox;
        if (requester.sender !== mail.ownerSlackId && !verifiedPrimaryOwner) {
          throw new CellectMailRefusal(
            "Cellect mailbox reads are limited to the verified mailbox owner",
          );
        }
        return requester;
      };
      const requester = await verifyOwner();
      const fetchImpl = async (...args) => {
        const current = await verifyOwner();
        if (current.sender !== requester.sender)
          throw new CellectMailRefusal("Mailbox requester changed during this operation");
        return (deps.fetch ?? fetch)(...args);
      };
      const token = await (deps.graphToken ?? graphToken)(mail, deps);
      const record = (extra) =>
        audit(mail.auditLog, {
          agentId: context.agentId,
          requester: requester.sender,
          mailbox: mail.mailbox,
          tool: "cellect_mail",
          action: input.action,
          ...extra,
        });

      if (input.action === "search") {
        const query = String(input.query ?? "")
          .replace(/"/g, "")
          .trim();
        if (!query) throw new Error("query is required for search");
        const limit = Math.min(Math.max(Number(input.maxResults) || 10, 1), 15);
        const payload = await graphGet(
          mail,
          token,
          `/users/${encodeURIComponent(mail.mailbox)}/messages?$search=${encodeURIComponent(`"${query}"`)}&$top=${limit}&$select=id,subject,from,receivedDateTime,internetMessageId,hasAttachments`,
          fetchImpl,
          { ConsistencyLevel: "eventual" },
        );
        const messages = (payload.value ?? []).map((item) => ({
          id: item.id,
          internetMessageId: item.internetMessageId,
          subject: item.subject,
          from: addressOf(item.from),
          receivedDateTime: item.receivedDateTime,
          hasAttachments: Boolean(item.hasAttachments),
        }));
        await verifyOwner();
        await record({ resultCount: messages.length });
        return textResult({
          mailbox: mail.mailbox,
          count: messages.length,
          messages,
          audience: AUDIENCE,
        });
      }

      if (input.action !== "read") throw new Error("action must be search or read");
      let message;
      if (input.internetMessageId) {
        const internetId = String(input.internetMessageId).trim();
        if (!INTERNET_ID.test(internetId))
          throw new Error("internetMessageId must be an RFC 822 id in angle brackets");
        const filter = `internetMessageId eq '${internetId.replace(/'/g, "''")}'`;
        const found = await graphGet(
          mail,
          token,
          `/users/${encodeURIComponent(mail.mailbox)}/messages?$filter=${encodeURIComponent(filter)}&$top=1&$select=id,subject,from,toRecipients,receivedDateTime,internetMessageId,body,hasAttachments`,
          fetchImpl,
        );
        message = found.value?.[0];
        if (!message) throw new CellectMailRefusal("That message is not in alex@cellect.ai");
      } else if (MESSAGE_ID.test(String(input.messageId ?? ""))) {
        message = await graphGet(
          mail,
          token,
          `/users/${encodeURIComponent(mail.mailbox)}/messages/${encodeURIComponent(input.messageId)}?$select=id,subject,from,toRecipients,receivedDateTime,internetMessageId,body,hasAttachments`,
          fetchImpl,
        );
      } else {
        throw new Error("internetMessageId or messageId is required for read");
      }
      const attachments = message.hasAttachments
        ? await readAttachments(mail, token, message.id, fetchImpl)
        : [];
      await verifyOwner();
      await record({
        internetMessageId: message.internetMessageId,
        attachmentCount: attachments.length,
      });
      return textResult({
        mailbox: mail.mailbox,
        internetMessageId: message.internetMessageId,
        subject: message.subject,
        from: addressOf(message.from),
        to: (message.toRecipients ?? []).map(addressOf).filter(Boolean),
        receivedDateTime: message.receivedDateTime,
        body: bodyText(message.body),
        attachments,
        audience: AUDIENCE,
      });
    },
  };
}
