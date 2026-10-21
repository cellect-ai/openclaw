// Operator-only preparation of a requester-owned connection. Never a tool.
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { graphGet, graphToken, openCache, sealCache } from "./cellect-mail.js";

export function verifyConnectionScopes(source, destination, scope, approval, harnessTenant) {
  const issuedScopes = String(scope ?? "").trim().split(/\s+/).map(value => value.replace(/^https:\/\/graph\.microsoft\.com\//i, ""));
  const mailOnly = new Set(["User.Read", "Mail.Read", "Mail.ReadWrite", "Mail.Send", "openid", "profile", "email", "offline_access"]);
  if (!issuedScopes.includes("Mail.ReadWrite") || !issuedScopes.includes("Mail.Send")) throw new Error("Microsoft connection lacks mail read/write/send permissions");
  if (issuedScopes.every(value => mailOnly.has(value))) return {scopePolicy: "mail-only"};
  if (!approval?.approvedBy || !approval?.approvedOn || !approval?.harnessTenants?.includes(harnessTenant)
      || approval.mailbox !== source.mailbox || destination.mailbox !== source.mailbox
      || approval.clientId !== source.clientId || approval.tenantId !== source.tenantId
      || destination.clientId !== source.clientId || destination.tenantId !== source.tenantId
      || !Array.isArray(approval.scopes) || issuedScopes.some(value => !approval.scopes.includes(value))) {
    throw new Error("Unrelated permissions will not be copied without exact owner/application/tenant/scope approval");
  }
  return {scopePolicy: "operator-approved-existing-connection", approvedBy: approval.approvedBy,
    approvedOn: approval.approvedOn, harnessTenants: approval.harnessTenants};
}

export async function prepareMailConnection(source, destination, deps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const now = Date.now();
  const sourceToken = await graphToken(source, deps);
  const profile = await graphGet(source, sourceToken, "/me?$select=mail,userPrincipalName", fetchImpl);
  if (![profile.mail, profile.userPrincipalName].some(value => typeof value === "string" && value.toLowerCase() === destination.mailbox)) {
    throw new Error("Source OAuth connection does not belong to the expected mailbox");
  }
  let sourceKey = null;
  try { sourceKey = Buffer.from((await fs.readFile(path.join(path.dirname(source.tokenCachePath), ".cache-key"), "utf8")).trim(), "base64"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const cache = openCache(await fs.readFile(source.tokenCachePath, "utf8"), sourceKey).cache;
  const refresh = Object.values(cache.RefreshToken ?? {}).find(entry => entry.client_id === source.clientId);
  if (!refresh?.secret) throw new Error("Source OAuth sign-in has no refresh token");
  const scopes = "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send offline_access";
  const response = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(source.tenantId)}/oauth2/v2.0/token`, {
    method: "POST", signal: AbortSignal.timeout(20_000), headers: {"content-type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({client_id: source.clientId, grant_type: "refresh_token", refresh_token: refresh.secret, scope: scopes}),
  });
  if (!response.ok) throw new Error(`M365 connection requires renewed consent (${response.status})`);
  const token = await response.json();
  if (!token.access_token || !token.refresh_token) throw new Error("Microsoft returned an incomplete OAuth connection");
  const scopePolicy = verifyConnectionScopes(source, destination, token.scope, deps.approval, deps.harnessTenant);
  const verified = await graphGet(destination, token.access_token, "/me?$select=mail,userPrincipalName", fetchImpl);
  if (![verified.mail, verified.userPrincipalName].some(value => typeof value === "string" && value.toLowerCase() === destination.mailbox)) {
    throw new Error("OAuth account mismatch");
  }
  const issued = Math.floor(now / 1000);
  const readCache = {AccessToken: {read: {client_id: source.clientId, target: token.scope, secret: token.access_token,
    expires_on: String(issued + Number(token.expires_in || 3600)), cached_at: String(issued)}},
    RefreshToken: {read: {client_id: source.clientId, secret: token.refresh_token}}};
  const directory = path.dirname(destination.tokenCachePath);
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  // Refuse replacement; the caller must inventory an existing connection.
  const key = randomBytes(32);
  await fs.writeFile(path.join(directory, ".cache-key"), key.toString("base64"), {flag: "wx", mode: 0o600});
  await fs.writeFile(destination.tokenCachePath, sealCache(readCache, key, now), {flag: "wx", mode: 0o600});
  await fs.writeFile(path.join(directory, "connection.json"), JSON.stringify({mailbox: destination.mailbox,
    clientId: source.clientId, tenantId: source.tenantId, accessScopes: token.scope, verifiedAt: new Date(now).toISOString(),
    ...scopePolicy, source: "operator-authorized reuse of existing owner OAuth connection; no sandbox credential"}), {flag: "wx", mode: 0o600});
  return {mailbox: destination.mailbox, accountVerified: true, mailReadWrite: true, mailSend: true, scopePolicy: scopePolicy.scopePolicy};
}
