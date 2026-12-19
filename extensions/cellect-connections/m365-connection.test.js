import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openCache } from "./cellect-mail.js";
import { prepareMailConnection, verifyConnectionScopes } from "./m365-connection.js";

test("separate encrypted connection requests mail read/write/send scopes and verifies Microsoft ownership twice", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-connect-"));
  try {
    const source = {
      mailbox: "owner@cellect.ai",
      clientId: "client",
      tenantId: "tenant",
      tokenCachePath: path.join(dir, "source.json"),
    };
    await fs.writeFile(
      source.tokenCachePath,
      JSON.stringify({
        _cacheEnvelope: true,
        data: JSON.stringify({
          AccessToken: {
            a: {
              client_id: "client",
              target: "Mail.Read Mail.Send",
              secret: "synthetic",
              expires_on: "4102444800",
            },
          },
          RefreshToken: { r: { client_id: "client", secret: "synthetic-refresh" } },
        }),
      }),
    );
    const target = { ...source, tokenCachePath: path.join(dir, "read", ".token-cache.json") };
    const calls = [];
    const fetch = async (url, init = {}) => {
      calls.push({ url, scope: String(init.body ?? "") });
      return {
        ok: true,
        json: async () =>
          url.includes("/me?")
            ? { mail: source.mailbox }
            : {
                access_token: "mail-token",
                refresh_token: "mail-refresh",
                expires_in: 3600,
                scope: "Mail.ReadWrite Mail.Send User.Read",
              },
      };
    };
    assert.equal((await prepareMailConnection(source, target, { fetch })).mailReadWrite, true);
    const request = calls.find((call) => call.url.includes("oauth2"));
    assert.match(request.scope, /Mail.ReadWrite/);
    assert.match(request.scope, /Mail.Send/);
    assert.doesNotMatch(request.scope, /Calendars|Files|Directory|\.default/);
    const key = Buffer.from(
      (await fs.readFile(path.join(dir, "read", ".cache-key"), "utf8")).trim(),
      "base64",
    );
    const saved = openCache(await fs.readFile(target.tokenCachePath, "utf8"), key).cache;
    assert.equal(saved.AccessToken.read.target, "Mail.ReadWrite Mail.Send User.Read");
    assert.equal(calls.filter((call) => call.url.includes("/me?")).length, 2);
    assert.ok((await fs.readFile(source.tokenCachePath, "utf8")).includes("Mail.Send"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("mail write authorization never permits copying unrelated Teams/files/directory scopes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-overgrant-"));
  try {
    const source = {
      mailbox: "owner@cellect.ai",
      clientId: "client",
      tenantId: "tenant",
      tokenCachePath: path.join(dir, "source.json"),
    };
    await fs.writeFile(
      source.tokenCachePath,
      JSON.stringify({
        _cacheEnvelope: true,
        data: JSON.stringify({
          AccessToken: {
            a: {
              client_id: "client",
              target: "Mail.Read",
              secret: "synthetic",
              expires_on: "4102444800",
            },
          },
          RefreshToken: { r: { client_id: "client", secret: "synthetic-refresh" } },
        }),
      }),
    );
    const target = { ...source, tokenCachePath: path.join(dir, "read", ".token-cache.json") };
    const fetch = async (url) => ({
      ok: true,
      json: async () =>
        url.includes("/me?")
          ? { mail: source.mailbox }
          : {
              access_token: "overbroad",
              refresh_token: "overbroad-refresh",
              scope:
                "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Files.ReadWrite.All",
            },
    });
    await assert.rejects(
      prepareMailConnection(source, target, { fetch }),
      /Unrelated permissions will not be copied/,
    );
    await assert.rejects(fs.stat(path.dirname(target.tokenCachePath)), { code: "ENOENT" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("existing broad connection reuse requires an exact owner/app/tenant and scope approval", () => {
  const source = { mailbox: "owner@cellect.ai", clientId: "client", tenantId: "microsoft-tenant" };
  const scopes = "Mail.ReadWrite Mail.Send Files.ReadWrite.All";
  const approval = {
    ...source,
    approvedBy: "Alex",
    approvedOn: "2026-10-21",
    harnessTenants: ["shape", "terra", "shape-test", "cellect", "operator"],
    scopes: scopes.split(" "),
  };
  for (const tenant of approval.harnessTenants)
    assert.equal(
      verifyConnectionScopes(source, source, scopes, approval, tenant).scopePolicy,
      "operator-approved-existing-connection",
    );
  for (const [src, dst, issued, approved, tenant] of [
    [source, source, scopes, undefined, "terra"],
    [source, source, scopes, approval, "unapproved"],
    [{ ...source, mailbox: "other@cellect.ai" }, source, scopes, approval, "terra"],
    [source, { ...source, mailbox: "other@cellect.ai" }, scopes, approval, "terra"],
    [{ ...source, clientId: "other-app" }, source, scopes, approval, "terra"],
    [{ ...source, tenantId: "other-directory" }, source, scopes, approval, "terra"],
    [source, source, scopes + " Directory.ReadWrite.All", approval, "terra"],
  ])
    assert.throws(() => verifyConnectionScopes(src, dst, issued, approved, tenant), /exact owner/);
});

import { prepareDeviceCodeMailConnection } from "./m365-connection.js";

async function deviceFixture(scope, me = { mail: "agent@cellect.ai" }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-device-"));
  const source = { clientId: "client", tenantId: "tenant" };
  const destination = {
    mailbox: "agent@cellect.ai",
    tokenCachePath: path.join(dir, "agent@cellect.ai", ".token-cache.json"),
  };
  const calls = [],
    prompts = [];
  let polls = 0;
  const fetch = async (url, init = {}) => {
    calls.push({ url, body: String(init.body ?? "") });
    if (url.endsWith("/devicecode"))
      return {
        ok: true,
        json: async () => ({
          device_code: "dc",
          user_code: "ABC-123",
          verification_uri: "https://microsoft.com/devicelogin",
          expires_in: 900,
          interval: 1,
        }),
      };
    if (url.endsWith("/token")) {
      polls++;
      return polls === 1
        ? { ok: false, status: 400, json: async () => ({ error: "authorization_pending" }) }
        : {
            ok: true,
            json: async () => ({
              access_token: "at-secret",
              refresh_token: "rt-secret",
              expires_in: 3600,
              scope,
            }),
          };
    }
    return { ok: true, json: async () => me };
  };
  return {
    dir,
    source,
    destination,
    calls,
    prompts,
    deps: { fetch, sleep: async () => {}, prompt: (p) => prompts.push(p) },
  };
}

test("device-code connection is mail-only, prompts only url and code, and seals the cache", async () => {
  const f = await deviceFixture(
    "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite offline_access",
  );
  try {
    const result = await prepareDeviceCodeMailConnection(f.source, f.destination, f.deps);
    assert.equal(result.mailSend, false);
    assert.deepEqual(f.prompts, [
      { verificationUri: "https://microsoft.com/devicelogin", userCode: "ABC-123" },
    ]);
    const request = f.calls.find((c) => c.url.endsWith("/devicecode")).body;
    assert.match(request, /Mail.ReadWrite/);
    assert.doesNotMatch(request, /Mail.Send/);
    const directory = path.dirname(f.destination.tokenCachePath);
    const key = Buffer.from(
      (await fs.readFile(path.join(directory, ".cache-key"), "utf8")).trim(),
      "base64",
    );
    const saved = openCache(await fs.readFile(f.destination.tokenCachePath, "utf8"), key).cache;
    assert.equal(saved.RefreshToken.read.secret, "rt-secret");
    const metadata = JSON.parse(await fs.readFile(path.join(directory, "connection.json"), "utf8"));
    assert.equal(metadata.source, "operator device-code sign-in by the mailbox owner; mail-only");
    assert.doesNotMatch(JSON.stringify(metadata), /secret/);
    await assert.rejects(
      prepareDeviceCodeMailConnection(f.source, f.destination, f.deps),
      /already exists/,
    );
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("device-code connection refuses Mail.Send, wrong account, and writes nothing", async () => {
  for (const [scope, me, pattern] of [
    ["Mail.ReadWrite Mail.Send User.Read", undefined, /not mail-only/],
    ["Mail.ReadWrite Files.Read User.Read", undefined, /not mail-only/],
    [
      "Mail.ReadWrite User.Read",
      { mail: "other@cellect.ai", userPrincipalName: "other@cellect.ai" },
      /mismatch/,
    ],
  ]) {
    const f = await deviceFixture(scope, me);
    try {
      await assert.rejects(
        prepareDeviceCodeMailConnection(f.source, f.destination, f.deps),
        pattern,
      );
      await assert.rejects(fs.stat(path.dirname(f.destination.tokenCachePath)), { code: "ENOENT" });
    } finally {
      await fs.rm(f.dir, { recursive: true, force: true });
    }
  }
});

test("device-code connection refuses the owner mailbox and foreign domains before any request", async () => {
  const f = await deviceFixture("Mail.ReadWrite");
  try {
    for (const mailbox of [
      "alex@cellect.ai",
      "ALEX@cellect.ai",
      "agent@example.com",
      "agent@cellect.ai.evil.com",
    ]) {
      await assert.rejects(
        prepareDeviceCodeMailConnection(f.source, { ...f.destination, mailbox }, f.deps),
        /non-owner @cellect.ai/,
      );
    }
    assert.equal(f.calls.length, 0);
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});

test("device-code connection surfaces only the error code on failure", async () => {
  const f = await deviceFixture("Mail.ReadWrite");
  f.deps.fetch = async (url) =>
    url.endsWith("/devicecode")
      ? {
          ok: true,
          json: async () => ({
            device_code: "dc",
            user_code: "U",
            verification_uri: "https://x",
            interval: 1,
          }),
        }
      : {
          ok: false,
          status: 400,
          json: async () => ({
            error: "authorization_declined",
            error_description: "secret detail",
          }),
        };
  try {
    await assert.rejects(
      prepareDeviceCodeMailConnection(f.source, f.destination, f.deps),
      (err) => /authorization_declined/.test(err.message) && !/secret detail/.test(err.message),
    );
  } finally {
    await fs.rm(f.dir, { recursive: true, force: true });
  }
});
