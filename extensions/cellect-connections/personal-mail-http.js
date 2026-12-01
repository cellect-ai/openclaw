import { timingSafeEqual } from "node:crypto";
import { audit } from "./cellect-mail.js";
import { createPersonalMailSession, DIRECT_ATTESTATION } from "./m365-personal-session.js";
import { pluginEntryConfig } from "./plugin-id.js";

export const PERSONAL_MAIL_PATH = "/plugins/cellect/personal-mail";
const fail = (code) => {
  throw new Error(code);
};
function secret(value) {
  if (typeof value === "string") return value.trim();
  if (value?.source === "env" && typeof value.id === "string") return process.env[value.id]?.trim();
  return undefined;
}
function equal(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    a.length < 32 ||
    b.length < 32 ||
    a.length > 512
  )
    return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function respond(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}
function fields(value, allowed, required = allowed) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k)) ||
    required.some((k) => !Object.hasOwn(value, k))
  )
    fail("personal_mail_invalid_request");
}
// Direct binding: Fi calls these actions without an agent turn. Each needs its own Fi grant action.
const REQUIRED_ACTION = {
  probe: "mail.discover",
  discover: "mail.discover",
  thread: "mail.read",
  attachment: "mail.read",
  recover: "mail.recover",
  trace: "mail.trace",
};
const DIRECT_ACTIONS = ["mail.discover", "mail.read", "mail.recover", "mail.trace"];
const providerId = (value) => typeof value === "string" && /^[^/\s?#]{8,400}$/.test(value);

export function createPersonalMailHttpHandler(api, overrides = {}) {
  const readRuntime = () => api.runtime?.config?.current?.() ?? api.config;
  const readConfig = () => pluginEntryConfig(readRuntime()) ?? {};
  return async (req, res) => {
    const runtime = readRuntime(),
      configuration = readConfig(),
      binding = configuration.personalMail;
    if (!binding?.enabled || runtime.hooks?.enabled !== true) {
      respond(res, 404, { error: "unavailable" });
      return;
    }
    const presented = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    const hooksToken = secret(runtime.hooks?.token);
    if (!equal(presented, hooksToken)) {
      respond(res, 401, { error: "unauthorized" });
      return;
    }
    if (req.method !== "POST") {
      respond(res, 405, { error: "method not allowed" });
      return;
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
      respond(res, 415, { error: "JSON required" });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort);
    const responseClosed = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once?.("close", responseClosed);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 3_000_000) {
          respond(res, 413, { error: "request too large" });
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        respond(res, 400, { error: "invalid JSON" });
        return;
      }
      fields(body, ["shadowAttestation", "action", "input"]);
      if (bytes > 262_144) {
        respond(res, 413, { error: "request too large" });
        return;
      }
      if (
        typeof body.shadowAttestation !== "string" ||
        body.shadowAttestation.length > 256 ||
        !DIRECT_ATTESTATION.test(body.shadowAttestation)
      )
        fail("personal_mail_invalid_request");
      if (!Object.hasOwn(REQUIRED_ACTION, body.action)) fail("personal_mail_invalid_request");
      const required = REQUIRED_ACTION[body.action];
      const capturedBinding = JSON.stringify(binding);
      const resolveGrant = async () => {
        const current = readRuntime(),
          c = readConfig();
        if (
          !equal(hooksToken, secret(current.hooks?.token)) ||
          JSON.stringify(c.personalMail) !== capturedBinding
        )
          fail("personal_mail_configuration_changed");
        const fi = current.plugins?.entries?.["fi-user"]?.config;
        const connection =
          binding.environment === "prod" ? fi : fi?.matrixEnvironments?.[binding.environment];
        const credential = connection?.brokerTokenEnv;
        const bearer =
          typeof credential === "string"
            ? process.env[credential] ||
              (/^[A-Z_][A-Z0-9_]*$/.test(credential) ? undefined : credential)
            : undefined;
        if (!connection?.baseUrl || !bearer) fail("personal_mail_fi_connection_unavailable");
        const response = await (overrides.fetch ?? fetch)(
          `${connection.baseUrl.replace(/\/+$/, "")}/api/mail-agent/background-grant`,
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
            headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
            body: JSON.stringify({ shadowAttestation: body.shadowAttestation }),
          },
        );
        if (!response.ok) fail("personal_mail_consent_unavailable");
        const grant = await response.json();
        // Every grant resolution (including the session's re-checks) must carry this call's action.
        if (
          !Array.isArray(grant?.actions) ||
          grant.actions.some((a) => !DIRECT_ACTIONS.includes(a)) ||
          !grant.actions.includes(required)
        )
          fail("personal_mail_action_not_granted");
        // The session reads mailbox data with its own "read" gate; the Fi action was checked above.
        return { ...grant, actions: ["read"] };
      };
      const session = await (overrides.createSession ?? createPersonalMailSession)(
        { shadowAttestation: body.shadowAttestation },
        {
          readConfig,
          resolveGrant,
          signal,
          fetch: overrides.fetch,
          audit: (event) =>
            audit(readConfig().m365Mail.auditLog, { tool: "personal_mail", ...event }),
        },
      );
      let result;
      if (body.action === "probe") {
        fields(body.input, []);
        // Probe proves only that Fi's direct grant and the owner's own M365 connection
        // are usable for read-only discovery. Agent turns are admitted separately
        // (m365-shadow-mail.js); no inference runs on this surface.
        result = {
          ...(req.headers?.["x-fi-mail-report-version"] === "2" ? { predictionReport: true } : {}),
          connectionActive: true,
          verifiedMailbox: session.scope.mailbox,
          principalId: session.scope.principalId,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        };
      } else if (body.action === "discover") {
        fields(body.input, ["startedAt", "cursor"]);
        result = await session.discover(body.input);
      } else if (body.action === "thread") {
        fields(body.input, ["messageId"]);
        if (!providerId(body.input.messageId)) fail("personal_mail_invalid_request");
        result = await session.readThread(body.input.messageId);
      } else if (body.action === "attachment") {
        fields(
          body.input,
          ["messageId", "attachmentId", "sourceRevision", "contextMessageId"],
          ["messageId", "attachmentId", "sourceRevision"],
        );
        if (
          !providerId(body.input.messageId) ||
          !providerId(body.input.attachmentId) ||
          (body.input.contextMessageId !== undefined && !providerId(body.input.contextMessageId)) ||
          !/^m365-source-v1-[a-f0-9]{64}$/.test(body.input.sourceRevision ?? "")
        )
          fail("personal_mail_invalid_request");
        result = await session.readAttachment(body.input);
      } else if (body.action === "trace") {
        fields(body.input, ["threadId", "sinceAt", "draftId"], ["threadId", "sinceAt"]);
        if (
          !providerId(body.input.threadId) ||
          typeof body.input.sinceAt !== "string" ||
          !Number.isFinite(Date.parse(body.input.sinceAt)) ||
          (body.input.draftId !== undefined &&
            body.input.draftId !== null &&
            !providerId(body.input.draftId))
        )
          fail("personal_mail_invalid_request");
        result = await session.traceThread({
          threadId: body.input.threadId,
          sinceAt: body.input.sinceAt,
          draftId: body.input.draftId ?? null,
        });
      } else if (body.action === "recover") {
        fields(body.input, ["messageId", "operationId"]);
        result = await session.recoverReplyDraft(body.input);
      }
      await session.assertCurrent();
      respond(res, 200, result);
    } catch (error) {
      // Never echo provider/model text, mailbox fields, tokens or message bodies.
      respond(res, error?.message === "personal_mail_invalid_request" ? 400 : 503, {
        error: "personal mail operation unavailable",
      });
    } finally {
      req.removeListener("aborted", abort);
      res.removeListener?.("close", responseClosed);
    }
  };
}
