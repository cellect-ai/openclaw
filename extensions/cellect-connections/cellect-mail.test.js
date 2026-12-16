import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CellectMailRefusal, bodyText, createCellectMailTool, graphToken } from "./cellect-mail.js";

const OWNER = "U0AD36FDHFC";

test("Fi own-account primary owner proof can read the pinned mailbox", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-owner-"));
  try {
    const cfg = mail(dir);
    let checks = 0;
    const tool = createCellectMailTool(
      {},
      { agentId: "cellect-main", messageChannel: "matrix" },
      {
        config: { cellectMail: cfg },
        resolveInvocation: async () => {
          checks++;
          return {
            sender: "alex@cellect.ai",
            mailbox: "alex@shape-technology.com",
            crossMailbox: false,
            accountProfile: { primaryEmail: "alex@cellect.ai" },
          };
        },
        graphToken: async () => "synthetic-token",
        fetch: async () => ({ ok: true, json: async () => ({ value: [] }) }),
      },
    );
    const result = await tool.execute("owner", { action: "search", query: "synthetic" });
    assert.equal(result.details.mailbox, "alex@cellect.ai");
    assert.equal(checks, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an alias, cross-account target or unproven primary cannot become the M365 owner", async () => {
  for (const changes of [
    { sender: "alex@shape-technology.com" },
    { crossMailbox: true },
    { accountProfile: { primaryEmail: "someone@cellect.ai" } },
    { accountProfile: undefined },
    { sender: "nicholas@terralegacyconstruction.com" },
  ]) {
    let fetched = false;
    const tool = createCellectMailTool(
      {},
      { agentId: "cellect-main", messageChannel: "matrix" },
      {
        config: { cellectMail: { mailbox: "alex@cellect.ai", ownerSlackId: OWNER } },
        resolveInvocation: async () => ({
          sender: "alex@cellect.ai",
          crossMailbox: false,
          accountProfile: { primaryEmail: "alex@cellect.ai" },
          ...changes,
        }),
        graphToken: async () => {
          fetched = true;
          return "synthetic-token";
        },
      },
    );
    await assert.rejects(
      tool.execute("denied", { action: "search", query: "synthetic" }),
      CellectMailRefusal,
    );
    assert.equal(fetched, false);
  }
});

test("revocation before a Graph read fails closed", async () => {
  let checks = 0,
    fetched = false;
  const tool = createCellectMailTool(
    {},
    { agentId: "cellect-main", messageChannel: "matrix" },
    {
      config: { cellectMail: { mailbox: "alex@cellect.ai", ownerSlackId: OWNER } },
      resolveInvocation: async () => {
        if (++checks > 1) throw new CellectMailRefusal("revoked");
        return { sender: OWNER };
      },
      graphToken: async () => "synthetic-token",
      fetch: async () => {
        fetched = true;
        return { ok: true, json: async () => ({ value: [] }) };
      },
    },
  );
  await assert.rejects(tool.execute("denied", { action: "search", query: "synthetic" }), /revoked/);
  assert.equal(fetched, false);
});

function mail(dir) {
  return {
    mailbox: "alex@cellect.ai",
    ownerSlackId: OWNER,
    clientId: "client-1",
    tenantId: "tenant-1",
    tokenCachePath: path.join(dir, "cache.json"),
    auditLog: path.join(dir, "audit.jsonl"),
  };
}

function envelope(expiresOn, secret = "access-old") {
  return {
    _cacheEnvelope: true,
    savedAt: 1,
    data: JSON.stringify({
      AccessToken: {
        a: {
          client_id: "client-1",
          target: "Mail.Read Mail.Send",
          secret,
          expires_on: String(expiresOn),
          cached_at: "1",
        },
      },
      RefreshToken: { r: { client_id: "client-1", secret: "refresh-old" } },
    }),
  };
}

test("a live access token is reused and not refreshed", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const cfg = mail(dir);
  await fs.writeFile(
    cfg.tokenCachePath,
    JSON.stringify(envelope(Math.floor(Date.now() / 1000) + 3600)),
  );
  let called = false;
  const token = await graphToken(cfg, {
    fetch: async () => {
      called = true;
    },
  });
  assert.equal(token, "access-old");
  assert.equal(called, false);
});

test("an expired token is refreshed and written back without a send scope request", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const cfg = mail(dir);
  await fs.writeFile(cfg.tokenCachePath, JSON.stringify(envelope(1)));
  const calls = [];
  const token = await graphToken(cfg, {
    fetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: String(init?.body ?? "") });
      return {
        ok: true,
        json: async () => ({
          access_token: "access-new",
          refresh_token: "refresh-new",
          expires_in: 3600,
        }),
      };
    },
  });
  assert.equal(token, "access-new");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /login\.microsoftonline\.com\/tenant-1\//);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].body, /scope=Mail\.Read\+Mail\.Send/);
  const saved = JSON.parse(JSON.parse(await fs.readFile(cfg.tokenCachePath, "utf8")).data);
  assert.equal(saved.AccessToken.a.secret, "access-new");
  assert.equal(saved.RefreshToken.r.secret, "refresh-new");
});

test("HTML document links retain their decoded destinations without executable markup", () => {
  const html =
    '<p>See <a href="https://encotech.sharepoint.com/sites/EncotechNJ/file.pdf?a=1&amp;b=2"><b>ZONING APPROVED SIGNATURE SET.pdf</b></a>.</p>' +
    "<p><a href='https://files.example.test/a?x=&#49;'>Single quote</a> <a href=https://files.example.test/b>Unquoted</a></p>" +
    '<a href="javascript:alert(1)">Unsafe</a><script>secret-script</script><style>hidden-style</style>';
  const text = bodyText({ contentType: "HTML", content: html });
  assert.match(
    text,
    /ZONING APPROVED SIGNATURE SET\.pdf \(https:\/\/encotech\.sharepoint\.com\/sites\/EncotechNJ\/file\.pdf\?a=1&b=2\)/,
  );
  assert.ok(text.includes("Single quote (https://files.example.test/a?x=1)"));
  assert.ok(text.includes("Unquoted (https://files.example.test/b)"));
  assert.ok(!/javascript:|<b>|secret-script|hidden-style/.test(text));
  assert.equal(
    bodyText({ contentType: "text", content: "  Already plain\n\nhttps://example.test/file  " }),
    "Already plain\n\nhttps://example.test/file",
  );
  assert.equal(
    bodyText({
      contentType: "html",
      content: '<a href="https://example.test/?x=&amp;amp;">Exact</a>',
    }),
    "Exact (https://example.test/?x=&amp;)",
  );
});

test("read uses the pinned mailbox and the handed-over message id", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const cfg = mail(dir);
  const urls = [];
  const tool = createCellectMailTool(
    {},
    { agentId: "cellect-main" },
    {
      config: { cellectMail: cfg, agents: ["cellect-main"], requesters: {} },
      resolveInvocation: async () => ({ sender: OWNER, mailbox: "alex@shape-technology.com" }),
      graphToken: async () => "token",
      fetch: async (url) => {
        urls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            value: [
              {
                id: "AAMkAG1",
                internetMessageId: "<draft@cellect.ai>",
                subject: "Revised draft",
                from: { emailAddress: { address: "ldanzis@foxrothschild.com" } },
                toRecipients: [{ emailAddress: { address: "alex@cellect.ai" } }],
                receivedDateTime: "2026-10-12T12:00:00Z",
                body: {
                  contentType: "html",
                  content:
                    '<p>See <a href="https://encotech.sharepoint.com/set.pdf">approved set</a>.</p>',
                },
                hasAttachments: false,
              },
            ],
          }),
        };
      },
    },
  );
  const result = await tool.execute("1", {
    action: "read",
    internetMessageId: "<draft@cellect.ai>",
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.mailbox, "alex@cellect.ai");
  assert.equal(payload.subject, "Revised draft");
  assert.equal(payload.body, "See approved set (https://encotech.sharepoint.com/set.pdf).");
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/users\/alex%40cellect\.ai\/messages\?/);
  assert.match(urls[0], /internetMessageId/);
  assert.doesNotMatch(urls[0], /shape-technology/);
});

test("another requester and another agent are refused", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const cfg = mail(dir);
  const denied = createCellectMailTool(
    {},
    { agentId: "cellect-main" },
    {
      config: { cellectMail: cfg },
      resolveInvocation: async () => ({ sender: "U0ACZDSC9SA" }),
      graphToken: async () => "token",
    },
  );
  await assert.rejects(
    denied.execute("1", { action: "search", query: "draft" }),
    CellectMailRefusal,
  );
  const otherAgent = createCellectMailTool(
    {},
    { agentId: "cellect-fi-admin" },
    {
      config: { cellectMail: cfg },
      resolveInvocation: async () => ({ sender: OWNER }),
      graphToken: async () => "token",
    },
  );
  await assert.rejects(
    otherAgent.execute("1", { action: "search", query: "draft" }),
    CellectMailRefusal,
  );
});

test("an encrypted cache still yields the access token", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cellect-mail-"));
  const cfg = mail(dir);
  const key = randomBytes(32);
  await fs.writeFile(path.join(dir, ".cache-key"), key.toString("base64"), { mode: 0o600 });
  const plain = JSON.stringify({
    _cacheEnvelope: true,
    data: JSON.stringify(JSON.parse(envelope(Math.floor(Date.now() / 1000) + 3600).data)),
    savedAt: Date.now(),
  });
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("ms365:v2:A256GCM:token-cache"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  await fs.writeFile(
    cfg.tokenCachePath,
    JSON.stringify({
      _cacheEnvelope: true,
      v: 2,
      alg: "A256GCM",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64"),
    }),
  );
  const token = await graphToken(cfg, {
    fetch: async () => {
      throw new Error("refresh");
    },
  });
  assert.equal(token, "access-old");
});
