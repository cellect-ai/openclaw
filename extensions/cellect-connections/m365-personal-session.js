import path from "node:path";
import { graphToken, bodyText } from "./cellect-mail.js";
import { mailWrite, readMailMutationReceipt, draftRevision } from "./m365-actions.js";
import {
  discoverPersonalMailPage,
  readPersonalMailThread,
  readPersonalMailAttachment,
  createPersonalReplyDraft,
  tracePersonalMail,
  PERSONAL_MAIL_PREFER,
} from "./m365-personal-intake.js";

const fail = (code) => {
  throw new Error(code);
};
/** Direct binding: Fi's own HTTP calls carry only a shadow attestation, no channel or generation. */
export const DIRECT_ATTESTATION = /^fsa:[^:\s]{1,200}:[A-Za-z0-9_-]{43}$/;
const UPLOAD_HOSTS = /(^|\.)(office\.com|office365\.com|microsoft\.com|outlook\.com)$/i;
const DRAFT_ID = /^[^/\s?#]{8,400}$/;
export const ATTACHMENT_DIRECT_LIMIT = 3_000_000;
const UPLOAD_CHUNK = 12 * 327_680;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const connectionIdentity = (c) => c && [c.clientId, c.tenantId, c.tokenCachePath];

/** Gateway code only. resolveGrant talks to Fi's authenticated consent endpoint;
 * it never accepts an email from a hook/model. readConfig supplies the current
 * deployment binding and requester-owned M365 connection. No native chat
 * requester is fabricated, and interactive mail tools retain their own gates. */
export async function createPersonalMailSession(input, deps) {
  const direct =
    input &&
    Object.keys(input).length === 1 &&
    typeof input.shadowAttestation === "string" &&
    input.shadowAttestation.length <= 256 &&
    DIRECT_ATTESTATION.test(input.shadowAttestation);
  if (
    !direct &&
    (!input ||
      Object.keys(input).some((k) => !["channelId", "generation"].includes(k)) ||
      typeof input.channelId !== "string" ||
      !input.channelId ||
      input.channelId.length > 200 ||
      !Number.isSafeInteger(input.generation) ||
      input.generation < 1)
  )
    fail("personal_mail_invalid_enrollment");
  const binder = direct
    ? { binding: "direct" }
    : { channelId: input.channelId, generation: input.generation };
  input = { ...input };
  const configuration = structuredClone(deps.readConfig());
  const binding = configuration.personalMail;
  if (
    !binding?.enabled ||
    !binding.orgId ||
    !["prod", "staging", "dev"].includes(binding.environment)
  )
    fail("personal_mail_background_disabled");
  const initial = await deps.resolveGrant(input);
  function validateGrant(grant) {
    const s = grant?.scope;
    if (
      !s ||
      s.orgId !== binding.orgId ||
      s.environment !== binding.environment ||
      s.provider !== "m365" ||
      !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s.mailbox ?? "") ||
      s.mailbox !== s.mailbox.toLowerCase() ||
      s.mailbox !== s.principalId ||
      (!direct && (grant.channelId !== input.channelId || grant.generation !== input.generation)) ||
      !Number.isFinite(Date.parse(grant.expiresAt)) ||
      Date.parse(grant.expiresAt) <= Date.now() ||
      Date.parse(grant.expiresAt) > Date.now() + 90_000 ||
      !Array.isArray(grant.actions) ||
      !grant.actions.includes("read") ||
      grant.actions.some((a) => !["read", "research", "track", "draft", "ask"].includes(a))
    )
      fail("personal_mail_grant_invalid");
    return s;
  }
  const scope = { ...validateGrant(initial) };
  const connection = configuration.m365Mail?.connections?.[scope.principalId];
  if (
    !connection?.clientId ||
    !connection?.tenantId ||
    !connection?.tokenCachePath?.startsWith("/") ||
    !configuration.m365Mail?.auditLog?.startsWith("/")
  )
    fail("personal_mail_own_connection_required");
  const selected = { ...connection, mailbox: scope.mailbox };
  const capturedConnection = connectionIdentity(selected);
  async function assertCurrent(action = "read") {
    const current = deps.readConfig();
    if (
      !same(current.personalMail, binding) ||
      !same(
        connectionIdentity(current.m365Mail?.connections?.[scope.principalId]),
        capturedConnection,
      ) ||
      current.m365Mail?.auditLog !== configuration.m365Mail.auditLog
    )
      fail("personal_mail_connection_changed");
    const grant = await deps.resolveGrant(input);
    if (!same(validateGrant(grant), scope) || !grant.actions.includes(action))
      fail("personal_mail_grant_changed");
    deps.signal?.throwIfAborted();
  }
  const fetchImpl = deps.fetch ?? fetch;
  await assertCurrent();
  const token = await (deps.token ?? graphToken)(selected, { fetch: fetchImpl });
  let ownDraft = null;
  async function request(resource, options = {}) {
    const method = options.method ?? "GET";
    // All routes originate in the closed adapter below. Defense in depth:
    // writes can only create an unsent reply, never send/update/delete/move.
    const url = new URL(`https://graph.microsoft.com/v1.0${resource}`);
    if (
      !resource.startsWith("/me") ||
      url.origin !== "https://graph.microsoft.com" ||
      url.hash ||
      !/^\/v1\.0\/me(?:\/|$)/.test(url.pathname) ||
      !["GET", "POST"].includes(method) ||
      (method === "POST" &&
        !/^\/me\/messages\/[^/?#]+\/createReply(?:All)?$/.test(resource) &&
        !(
          ownDraft &&
          (resource === `/me/messages/${encodeURIComponent(ownDraft)}/attachments` ||
            resource ===
              `/me/messages/${encodeURIComponent(ownDraft)}/attachments/createUploadSession`)
        ))
    )
      fail("personal_mail_provider_route_forbidden");
    await assertCurrent(method === "POST" ? "draft" : "read");
    const response = await fetchImpl(url.href, {
      method,
      redirect: "error",
      signal: deps.signal
        ? AbortSignal.any([deps.signal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000),
      headers: {
        ...options.headers,
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": options.rawBody === undefined ? "application/json" : "text/plain",
        Prefer: options.headers?.Prefer ?? 'IdType="ImmutableId"',
      },
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
    });
    if (!response.ok) {
      const error = new Error(`personal_mail_provider_failed_${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? {} : response.json();
  }
  const profile = await request("/me?$select=id,mail,userPrincipalName,proxyAddresses");
  if (
    !profile?.id ||
    ![profile.mail, profile.userPrincipalName].some(
      (v) => typeof v === "string" && v.toLowerCase() === scope.principalId,
    )
  )
    fail("personal_mail_provider_owner_mismatch");
  await assertCurrent();
  await deps.audit({ ...binder, phase: "authorized" });
  const ownAddresses = [
    ...new Set(
      [
        scope.mailbox,
        profile.mail,
        profile.userPrincipalName,
        ...(profile.proxyAddresses ?? [])
          .filter((value) => typeof value === "string" && /^smtp:/i.test(value))
          .map((value) => value.slice(5)),
      ]
        .filter(
          (value) => typeof value === "string" && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value),
        )
        .map((value) => value.toLowerCase()),
    ),
  ];
  const provider = {
    request,
    assertCurrent,
    ownAddresses,
    writeDraft: (draft, beforeCreate, replyMime) =>
      mailWrite({
        request: async (resource, options = {}) => {
          if (options.method === "POST") await beforeCreate();
          return request(resource, options);
        },
        root: "/me",
        mailbox: scope.mailbox,
        primaryMailbox: scope.mailbox,
        requester: { email: scope.principalId },
        config: configuration,
        input: draft,
        replyMime,
        verifyCurrent: () => assertCurrent("draft"),
        // The host audit callback must persist only these identifiers/statuses.
        audit: (event) => deps.audit({ ...binder, ...event }),
      }),
  };
  return {
    scope,
    providerOwnerId: profile.id,
    assertCurrent,
    discover: (query) => discoverPersonalMailPage({ ...query, mailbox: scope.mailbox }, provider),
    readThread: (messageId) =>
      readPersonalMailThread({ mailbox: scope.mailbox, messageId }, provider),
    readAttachment: (input) =>
      readPersonalMailAttachment({ ...input, mailbox: scope.mailbox }, provider),
    traceThread: (input) => tracePersonalMail({ ...input, mailbox: scope.mailbox }, provider),
    createReplyDraft: async (draft) => {
      const created = await createPersonalReplyDraft(
        { ...draft, mailbox: scope.mailbox },
        provider,
      );
      ownDraft = created.messageId;
      return created;
    },
    /** Attach files to the draft this session just created, and only to it. Returns only after Graph lists them. */
    async attachToDraft(draftId, files) {
      if (
        !ownDraft ||
        draftId !== ownDraft ||
        !DRAFT_ID.test(draftId) ||
        !Array.isArray(files) ||
        !files.length
      )
        fail("personal_mail_attach_forbidden");
      const base = `/me/messages/${encodeURIComponent(draftId)}`;
      const shape = `${base}?$select=id,conversationId,isDraft,from,toRecipients,ccRecipients,bccRecipients`;
      const addresses = (list) =>
        (list ?? []).map((r) => r.emailAddress?.address?.toLowerCase()).sort();
      const state = (draft) =>
        JSON.stringify({
          id: draft.id,
          conversationId: draft.conversationId,
          isDraft: draft.isDraft,
          from: draft.from?.emailAddress?.address?.toLowerCase(),
          to: addresses(draft.toRecipients),
          cc: addresses(draft.ccRecipients),
          bcc: addresses(draft.bccRecipients),
        });
      const before = await request(shape);
      if (
        before.id !== draftId ||
        before.isDraft !== true ||
        addresses(before.bccRecipients).length
      )
        fail("personal_mail_attach_draft_unverified");
      for (const file of files) {
        const bytes = file.bytes;
        if (!Buffer.isBuffer(bytes) || !bytes.length || typeof file.name !== "string" || !file.name)
          fail("personal_mail_attach_invalid");
        const contentType = file.contentType || "application/octet-stream";
        if (bytes.length <= ATTACHMENT_DIRECT_LIMIT) {
          await request(`${base}/attachments`, {
            method: "POST",
            body: {
              "@odata.type": "#microsoft.graph.fileAttachment",
              name: file.name,
              contentType,
              contentBytes: bytes.toString("base64"),
            },
          });
          continue;
        }
        const upload = await request(`${base}/attachments/createUploadSession`, {
          method: "POST",
          body: {
            AttachmentItem: {
              attachmentType: "file",
              name: file.name,
              size: bytes.length,
              contentType,
            },
          },
        });
        let target;
        try {
          target = new URL(upload?.uploadUrl);
        } catch {
          fail("personal_mail_attach_upload_url_invalid");
        }
        if (
          target.protocol !== "https:" ||
          target.username ||
          target.password ||
          !UPLOAD_HOSTS.test(target.hostname)
        )
          fail("personal_mail_attach_upload_url_invalid");
        for (let start = 0; start < bytes.length; start += UPLOAD_CHUNK) {
          const end = Math.min(start + UPLOAD_CHUNK, bytes.length) - 1;
          await assertCurrent("draft");
          const response = await fetchImpl(target.href, {
            method: "PUT",
            redirect: "error",
            signal: deps.signal
              ? AbortSignal.any([deps.signal, AbortSignal.timeout(120_000)])
              : AbortSignal.timeout(120_000),
            headers: {
              "content-type": "application/octet-stream",
              "content-range": `bytes ${start}-${end}/${bytes.length}`,
            },
            body: bytes.subarray(start, end + 1),
          });
          if (!response.ok) fail(`personal_mail_attach_upload_failed_${response.status}`);
        }
      }
      const after = await request(shape);
      if (state(after) !== state(before)) fail("personal_mail_attach_recipients_changed");
      const saved = await request(`${base}/attachments?$select=id,name,size,contentType,isInline`);
      const names = (saved.value ?? []).map((a) => a.name).sort();
      if (JSON.stringify(names) !== JSON.stringify(files.map((f) => f.name).sort()))
        fail("personal_mail_attach_unverified");
      await assertCurrent("draft");
      return { attached: files.length };
    },
    async recoverReplyDraft({ operationId, messageId }) {
      if (!/^[a-f0-9]{64}$/.test(operationId ?? "") || !/^[^/\s?#]{8,400}$/.test(messageId ?? ""))
        fail("personal_mail_invalid_recovery");
      await assertCurrent();
      const receipt = await readMailMutationReceipt(
        path.join(path.dirname(configuration.m365Mail.auditLog), "m365-mail-operations"),
        [scope.principalId, scope.mailbox],
        operationId,
      );
      await assertCurrent();
      // The pending receipt is written before the first provider request, so no
      // receipt means no write ever started. A receipt without a draft id stays
      // unknown: a lost response before the checkpoint is not proof of failure.
      if (!receipt) return { state: "absent" };
      if (receipt.action !== "reply_draft" || receipt.sourceMessageId !== messageId)
        fail("personal_mail_receipt_scope_mismatch");
      const draftId =
        receipt.status === "completed"
          ? receipt.result?.messageId
          : receipt.stage === "draft-created"
            ? receipt.messageId
            : null;
      if (!draftId) return { state: "unknown", reason: "provider_acceptance_unresolved" };
      if (!/^[^/\s?#]{8,400}$/.test(draftId)) fail("personal_mail_invalid_receipt");
      let current;
      try {
        current = await request(
          `/me/messages/${encodeURIComponent(draftId)}?$select=id,isDraft,changeKey,from,webLink,toRecipients,ccRecipients,bccRecipients,body`,
          { headers: { Prefer: PERSONAL_MAIL_PREFER } },
        );
      } catch (error) {
        if (error.status === 404) return { state: "unknown", reason: "recorded_draft_unavailable" };
        throw error;
      }
      await assertCurrent();
      if (
        current.id !== draftId ||
        !ownAddresses.includes(current.from?.emailAddress?.address?.toLowerCase())
      )
        fail("personal_mail_recovery_owner_mismatch");
      const revision = draftRevision(current, scope.mailbox);
      if (!revision || typeof current.isDraft !== "boolean")
        fail("personal_mail_recovery_incomplete");
      // Never modify the found object. Recovery proves existence, not that the
      // complete preparation adapter finished all its checks after the provider
      // writer checkpoint. Further review belongs to the user in both cases.
      // Addresses only (lower-cased, deduplicated); names and bodies are never returned.
      const recipients = [
        ...new Set(
          [current.toRecipients, current.ccRecipients, current.bccRecipients].flatMap((list) =>
            Array.isArray(list)
              ? list
                  .map((r) => r?.emailAddress?.address)
                  .filter((a) => typeof a === "string" && a)
                  .map((a) => a.toLowerCase())
              : [],
          ),
        ),
      ];
      return {
        state: "found",
        messageId: draftId,
        draftRevision: revision,
        isDraft: current.isDraft,
        ownership: "user_review",
        webLink: current.webLink ?? null,
        recipients,
        // The proposal as created, for Fi's private outcome trace: text only, bounded, never logged.
        ...(typeof current.body?.content === "string"
          ? { proposalText: bodyText(current.body).slice(0, 20_000) }
          : {}),
      };
    },
  };
}
