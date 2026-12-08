import { createHash } from "node:crypto";
import path from "node:path";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import {
  delegatedFetch,
  exchange,
  FI_ADMIN_DELEGATION_AGENT_ID,
  lookupDelegation,
} from "./fi-delegation.js";
import type { ProvenRequester } from "./requester-proof.js";

/** Matches M365 outgoing attachment ceiling (`MAX_OUTGOING_BYTES`). */
export const MAX_OUTGOING_MAIL_BYTES = 150 * 1024 * 1024;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ARTIFACT_ID = /^ga_[0-9a-f-]{36}$/;
const DOCUMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/;
const PROJECT_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

export type FiMailAttachmentSource =
  | { kind: "artifact"; artifactId: string; name?: string }
  | {
      kind: "document";
      documentId: string;
      roomId?: string;
      projectSlug?: string;
      name?: string;
    };

export type ResolvedFiMailAttachment = {
  bytes: Buffer;
  fileName: string;
  contentType: string;
  sha256: string;
};

const refuse = (reason: string) => new Error(`${reason} Nothing was attached.`);

function safeFileName(value: string): boolean {
  return (
    Boolean(value) &&
    value.length <= 180 &&
    value === path.basename(value) &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.startsWith(".") &&
    !/\p{Cc}/u.test(value)
  );
}

/** Validate a Fi-backed outgoing mail attachment reference before any fetch. */
export function parseFiMailAttachmentSource(value: unknown): FiMailAttachmentSource {
  if (!value || typeof value !== "object") {
    throw refuse("Provide a Fi documentId (with roomId or projectSlug) or a generated artifactId.");
  }
  const v = value as Record<string, unknown>;
  const text = (key: string) => (typeof v[key] === "string" ? (v[key] as string).trim() : "");
  const artifactId = text("artifactId");
  const documentId = text("documentId");
  const roomId = text("roomId");
  const projectSlug = text("projectSlug");
  const name = text("name");

  if (name && !safeFileName(name)) {
    throw refuse("Use a safe attachment filename only, never a path.");
  }

  if (artifactId) {
    if (documentId || roomId || projectSlug) {
      throw refuse(
        "Specify either artifactId or documentId (with roomId or projectSlug), not both.",
      );
    }
    if (!ARTIFACT_ID.test(artifactId)) {
      throw refuse("Invalid generated artifactId.");
    }
    return { kind: "artifact", artifactId, ...(name ? { name } : {}) };
  }

  if (!documentId) {
    throw refuse("Provide a Fi documentId (with roomId or projectSlug) or a generated artifactId.");
  }
  if (!DOCUMENT_ID.test(documentId) || documentId.includes("..")) {
    throw refuse("Invalid Fi documentId.");
  }
  if (Boolean(roomId) === Boolean(projectSlug)) {
    throw refuse(
      "Pass either roomId or projectSlug alongside documentId, not both and not neither.",
    );
  }
  if (roomId && !ROOM_ID.test(roomId)) {
    throw refuse("Invalid Fi roomId.");
  }
  if (projectSlug && (!PROJECT_SLUG.test(projectSlug) || projectSlug.includes(".."))) {
    throw refuse("Invalid Fi projectSlug.");
  }
  return {
    kind: "document",
    documentId,
    ...(roomId ? { roomId } : { projectSlug }),
    ...(name ? { name } : {}),
  };
}

function downloadPath(
  orgSlug: string,
  source: Extract<FiMailAttachmentSource, { kind: "document" }>,
): string {
  const org = encodeURIComponent(orgSlug);
  const doc = encodeURIComponent(source.documentId);
  if (source.roomId) {
    return `/api/${org}/datarooms/${encodeURIComponent(source.roomId)}/documents/${doc}/file?download=1`;
  }
  return `/api/${org}/${encodeURIComponent(source.projectSlug!)}/docs/${doc}/file?download=1`;
}

function extractFileName(response: Response, fallbackId: string): string {
  const disposition = response.headers.get("content-disposition") ?? "";
  let candidate = "";
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      candidate = decodeURIComponent(star[1].trim().replace(/^"(.*)"$/, "$1"));
    } catch {
      candidate = "";
    }
  }
  if (!candidate) {
    const quoted = /filename\s*=\s*"([^"\r\n]+)"/i.exec(disposition);
    const bare = !quoted ? /filename\s*=\s*([^;\r\n]+)/i.exec(disposition) : null;
    candidate = (quoted?.[1] ?? bare?.[1] ?? "").trim();
  }
  const base = path
    .basename(candidate.replace(/\\/g, "/"))
    .replace(/\p{Cc}/gu, "")
    .trim();
  if (safeFileName(base)) {
    return base;
  }
  return `document-${fallbackId.slice(0, 32)}`;
}

function extractContentType(response: Response): string {
  const raw =
    (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TYPE.test(raw) ? raw : "application/octet-stream";
}

async function readBoundedBytes(response: Response): Promise<Buffer> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > MAX_OUTGOING_MAIL_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw refuse("Outgoing attachment must be between 1 byte and 150 MB.");
    }
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_OUTGOING_MAIL_BYTES) {
      throw refuse("Outgoing attachment must be between 1 byte and 150 MB.");
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value?.byteLength) {
        continue;
      }
      total += value.byteLength;
      if (total > MAX_OUTGOING_MAIL_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw refuse("Outgoing attachment must be between 1 byte and 150 MB.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) {
    throw refuse("Fi returned an empty document.");
  }
  return Buffer.concat(chunks, total);
}

async function finalizeDownload(
  response: Response,
  source: Extract<FiMailAttachmentSource, { kind: "document" }>,
): Promise<ResolvedFiMailAttachment> {
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => undefined);
    throw refuse("The requester is not authorized to read that Fi document.");
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw refuse("That Fi document was not found under the specified room or project.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw refuse(`Fi could not serve that document (${response.status}).`);
  }
  const bytes = await readBoundedBytes(response);
  const fileName = source.name ?? extractFileName(response, source.documentId);
  const contentType = extractContentType(response);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, fileName, contentType, sha256 };
}

/**
 * Fetch a Fi document's raw bytes under the verified requester's Fi-admin
 * delegation so `m365_mail(action="attach")` never needs inline base64 chunks
 * or raw gateway filesystem paths.
 */
export async function fetchFiDocumentForAdminMail(
  context: OpenClawPluginToolContext,
  source: Extract<FiMailAttachmentSource, { kind: "document" }>,
  proven: () => ProvenRequester | undefined,
): Promise<ResolvedFiMailAttachment> {
  const assertCurrent = () => {
    if (!context.assertInvocationCurrent) {
      throw refuse("Attaching a Fi document requires a current host-bound invocation.");
    }
    context.assertInvocationCurrent();
  };
  assertCurrent();
  const requester = proven();
  if (!requester) {
    throw refuse("This turn's requester is no longer verified.");
  }
  const delegation = await lookupDelegation(requester.connection, requester.body, {
    agentId: FI_ADMIN_DELEGATION_AGENT_ID,
    turn: requester.turn,
    expectedSlackRequesterEmail: requester.expectedSlackRequesterEmail,
    signal: AbortSignal.timeout(15_000),
  });
  if (!delegation) {
    throw refuse("The requester is not linked to an active Fi member.");
  }
  if (typeof delegation.fi?.token !== "string" || !JWT.test(delegation.fi.token)) {
    throw refuse("Fi did not issue a usable requester credential.");
  }
  assertCurrent();
  const response = await delegatedFetch(
    requester.connection,
    delegation,
    downloadPath(delegation.user.orgSlug, source),
    {
      method: "GET",
      headers: { accept: "*/*" },
      signal: AbortSignal.timeout(120_000),
    },
  ).catch(() => {
    throw refuse("Fi document download failed.");
  });
  const resolved = await finalizeDownload(response, source);
  assertCurrent();
  const current = proven();
  if (
    JSON.stringify(current?.body) !== JSON.stringify(requester.body) ||
    current?.expectedSlackRequesterEmail !== requester.expectedSlackRequesterEmail
  ) {
    throw refuse("This turn's requester changed during the download.");
  }
  return resolved;
}

/**
 * Fetch a Fi document's raw bytes under the verified requester's Fi-user
 * delegation for `m365_mail(action="attach")`.
 */
export async function fetchFiDocumentForUserMail(
  api: OpenClawPluginApi,
  context: OpenClawPluginToolContext,
  source: Extract<FiMailAttachmentSource, { kind: "document" }>,
): Promise<ResolvedFiMailAttachment> {
  const assertCurrent = () => {
    if (!context.assertInvocationCurrent) {
      throw refuse("Attaching a Fi document requires a current host-bound invocation.");
    }
    context.assertInvocationCurrent();
  };
  assertCurrent();
  const { config, delegation } = await exchange(api, context);
  if (typeof delegation.fi?.token !== "string" || !JWT.test(delegation.fi.token)) {
    throw refuse("Fi did not issue a usable requester credential.");
  }
  assertCurrent();
  const response = await delegatedFetch(
    config,
    delegation,
    downloadPath(delegation.user.orgSlug, source),
    {
      method: "GET",
      headers: { accept: "*/*" },
      signal: AbortSignal.timeout(120_000),
    },
  ).catch(() => {
    throw refuse("Fi document download failed.");
  });
  const resolved = await finalizeDownload(response, source);
  assertCurrent();
  return resolved;
}
