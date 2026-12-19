import { randomBytes } from "node:crypto";
// Operator-only preparation of a requester-owned connection. Never a tool.
import fs from "node:fs/promises";
import path from "node:path";
import { graphGet, graphToken, openCache, sealCache } from "./cellect-mail.js";

export function verifyConnectionScopes(source, destination, scope, approval, harnessTenant) {
  const issuedScopes = String(scope ?? "")
    .trim()
    .split(/\s+/)
    .map((value) => value.replace(/^https:\/\/graph\.microsoft\.com\//i, ""));
  const mailOnly = new Set([
    "User.Read",
    "Mail.Read",
    "Mail.ReadWrite",
    "Mail.Send",
    "openid",
    "profile",
    "email",
    "offline_access",
  ]);
  if (!issuedScopes.includes("Mail.ReadWrite") || !issuedScopes.includes("Mail.Send"))
    throw new Error("Microsoft connection lacks mail read/write/send permissions");
  if (issuedScopes.every((value) => mailOnly.has(value))) return { scopePolicy: "mail-only" };
  if (
    !approval?.approvedBy ||
    !approval?.approvedOn ||
    !approval?.harnessTenants?.includes(harnessTenant) ||
    approval.mailbox !== source.mailbox ||
    destination.mailbox !== source.mailbox ||
    approval.clientId !== source.clientId ||
    approval.tenantId !== source.tenantId ||
    destination.clientId !== source.clientId ||
    destination.tenantId !== source.tenantId ||
    !Array.isArray(approval.scopes) ||
    issuedScopes.some((value) => !approval.scopes.includes(value))
  ) {
    throw new Error(
      "Unrelated permissions will not be copied without exact owner/application/tenant/scope approval",
    );
  }
  return {
    scopePolicy: "operator-approved-existing-connection",
    approvedBy: approval.approvedBy,
    approvedOn: approval.approvedOn,
    harnessTenants: approval.harnessTenants,
  };
}

export async function prepareMailConnection(source, destination, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = Date.now();
  const sourceToken = await graphToken(source, deps);
  const profile = await graphGet(
    source,
    sourceToken,
    "/me?$select=mail,userPrincipalName",
    fetchImpl,
  );
  if (
    ![profile.mail, profile.userPrincipalName].some(
      (value) => typeof value === "string" && value.toLowerCase() === destination.mailbox,
    )
  ) {
    throw new Error("Source OAuth connection does not belong to the expected mailbox");
  }
  let sourceKey = null;
  try {
    sourceKey = Buffer.from(
      (
        await fs.readFile(path.join(path.dirname(source.tokenCachePath), ".cache-key"), "utf8")
      ).trim(),
      "base64",
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const cache = openCache(await fs.readFile(source.tokenCachePath, "utf8"), sourceKey).cache;
  const refresh = Object.values(cache.RefreshToken ?? {}).find(
    (entry) => entry.client_id === source.clientId,
  );
  if (!refresh?.secret) throw new Error("Source OAuth sign-in has no refresh token");
  const scopes =
    "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send offline_access";
  const response = await fetchImpl(
    `https://login.microsoftonline.com/${encodeURIComponent(source.tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: source.clientId,
        grant_type: "refresh_token",
        refresh_token: refresh.secret,
        scope: scopes,
      }),
    },
  );
  if (!response.ok)
    throw new Error(`M365 connection requires renewed consent (${response.status})`);
  const token = await response.json();
  if (!token.access_token || !token.refresh_token)
    throw new Error("Microsoft returned an incomplete OAuth connection");
  const scopePolicy = verifyConnectionScopes(
    source,
    destination,
    token.scope,
    deps.approval,
    deps.harnessTenant,
  );
  const verified = await graphGet(
    destination,
    token.access_token,
    "/me?$select=mail,userPrincipalName",
    fetchImpl,
  );
  if (
    ![verified.mail, verified.userPrincipalName].some(
      (value) => typeof value === "string" && value.toLowerCase() === destination.mailbox,
    )
  ) {
    throw new Error("OAuth account mismatch");
  }
  const issued = Math.floor(now / 1000);
  const readCache = {
    AccessToken: {
      read: {
        client_id: source.clientId,
        target: token.scope,
        secret: token.access_token,
        expires_on: String(issued + Number(token.expires_in || 3600)),
        cached_at: String(issued),
      },
    },
    RefreshToken: { read: { client_id: source.clientId, secret: token.refresh_token } },
  };
  const directory = path.dirname(destination.tokenCachePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Refuse replacement; the caller must inventory an existing connection.
  const key = randomBytes(32);
  await fs.writeFile(path.join(directory, ".cache-key"), key.toString("base64"), {
    flag: "wx",
    mode: 0o600,
  });
  await fs.writeFile(destination.tokenCachePath, sealCache(readCache, key, now), {
    flag: "wx",
    mode: 0o600,
  });
  await fs.writeFile(
    path.join(directory, "connection.json"),
    JSON.stringify({
      mailbox: destination.mailbox,
      clientId: source.clientId,
      tenantId: source.tenantId,
      accessScopes: token.scope,
      verifiedAt: new Date(now).toISOString(),
      ...scopePolicy,
      source: "operator-authorized reuse of existing owner OAuth connection; no sandbox credential",
    }),
    { flag: "wx", mode: 0o600 },
  );
  return {
    mailbox: destination.mailbox,
    accountVerified: true,
    mailReadWrite: true,
    mailSend: true,
    scopePolicy: scopePolicy.scopePolicy,
  };
}

const DEVICE_SCOPES =
  "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite offline_access";
const DEVICE_MAIL_ONLY = new Set([
  "User.Read",
  "Mail.Read",
  "Mail.ReadWrite",
  "openid",
  "profile",
  "email",
  "offline_access",
]);
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * Operator-only: connect a mailbox by its own owner's device-code sign-in with
 * the gateway's existing application, for mail read/write WITHOUT Mail.Send.
 * `prompt` receives only the verification URL and user code. Token bodies and
 * provider error text are never surfaced.
 */
export async function prepareDeviceCodeMailConnection(source, destination, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const mailbox = String(destination?.mailbox ?? "");
  if (
    mailbox !== mailbox.toLowerCase() ||
    !/^[a-z0-9._+-]+@cellect\.ai$/.test(mailbox) ||
    mailbox === "alex@cellect.ai"
  ) {
    throw new Error("Device-code connections are only for non-owner @cellect.ai mailboxes");
  }
  if (!source?.clientId || !source?.tenantId)
    throw new Error("Gateway Microsoft application is not configured");
  const cachePath = destination.tokenCachePath;
  const directory = path.dirname(cachePath ?? "");
  if (
    !path.isAbsolute(cachePath ?? "") ||
    path.basename(cachePath) !== ".token-cache.json" ||
    path.basename(directory) !== mailbox
  ) {
    throw new Error("Destination must be <connections>/<mailbox>/.token-cache.json");
  }
  const exists = await fs.stat(directory).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (exists) throw new Error("Destination connection already exists; refusing replacement");
  if (typeof deps.prompt !== "function")
    throw new Error("A prompt for the verification code is required");
  const base = `https://login.microsoftonline.com/${encodeURIComponent(source.tenantId)}/oauth2/v2.0`;
  const form = (body) => ({
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const started = await fetchImpl(
    `${base}/devicecode`,
    form({ client_id: source.clientId, scope: DEVICE_SCOPES }),
  );
  if (!started.ok) throw new Error(`Microsoft device sign-in could not start (${started.status})`);
  const device = await started.json();
  if (!device.device_code || !device.user_code || !device.verification_uri)
    throw new Error("Microsoft returned an incomplete device sign-in");
  await deps.prompt({ verificationUri: device.verification_uri, userCode: device.user_code });
  const deadline = (deps.now ?? Date.now)() + Number(device.expires_in || 900) * 1000;
  let interval = Math.max(1, Number(device.interval || 5)) * 1000;
  let token;
  while (!token) {
    if ((deps.now ?? Date.now)() >= deadline)
      throw new Error("Device sign-in expired before it was completed");
    await sleep(interval);
    const response = await fetchImpl(
      `${base}/token`,
      form({
        client_id: source.clientId,
        grant_type: DEVICE_GRANT,
        device_code: device.device_code,
      }),
    );
    const body = await response.json();
    if (response.ok && body.access_token) {
      token = body;
      break;
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new Error(
      `Device sign-in failed (${String(body.error ?? response.status)
        .replace(/[^\w.-]/g, "")
        .slice(0, 60)})`,
    );
  }
  if (!token.refresh_token) throw new Error("Microsoft returned an incomplete OAuth connection");
  const issuedScopes = String(token.scope ?? "")
    .trim()
    .split(/\s+/)
    .map((value) => value.replace(/^https:\/\/graph\.microsoft\.com\//i, ""));
  if (
    issuedScopes.includes("Mail.Send") ||
    issuedScopes.some((value) => !DEVICE_MAIL_ONLY.has(value)) ||
    !issuedScopes.includes("Mail.ReadWrite")
  ) {
    throw new Error("Issued permissions are not mail-only read/write without Mail.Send");
  }
  const profile = await graphGet(
    source,
    token.access_token,
    "/me?$select=mail,userPrincipalName",
    fetchImpl,
  );
  if (
    ![profile.mail, profile.userPrincipalName].some(
      (value) => typeof value === "string" && value.toLowerCase() === mailbox,
    )
  ) {
    throw new Error("OAuth account mismatch");
  }
  const now = (deps.now ?? Date.now)();
  const issued = Math.floor(now / 1000);
  const cache = {
    AccessToken: {
      read: {
        client_id: source.clientId,
        target: token.scope,
        secret: token.access_token,
        expires_on: String(issued + Number(token.expires_in || 3600)),
        cached_at: String(issued),
      },
    },
    RefreshToken: { read: { client_id: source.clientId, secret: token.refresh_token } },
  };
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await fs.writeFile(path.join(directory, ".cache-key"), key.toString("base64"), {
    flag: "wx",
    mode: 0o600,
  });
  await fs.writeFile(cachePath, sealCache(cache, key, now), { flag: "wx", mode: 0o600 });
  await fs.writeFile(
    path.join(directory, "connection.json"),
    JSON.stringify({
      mailbox,
      clientId: source.clientId,
      tenantId: source.tenantId,
      accessScopes: token.scope,
      verifiedAt: new Date(now).toISOString(),
      scopePolicy: "mail-only",
      source: "operator device-code sign-in by the mailbox owner; mail-only",
    }),
    { flag: "wx", mode: 0o600 },
  );
  return {
    mailbox,
    accountVerified: true,
    mailReadWrite: true,
    mailSend: false,
    scopePolicy: "mail-only",
  };
}
