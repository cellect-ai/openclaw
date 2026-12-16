import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sealCache } from "./cellect-mail.js";
import plugin from "./index.js";
import {
  createM365MailTool,
  M365MailRefusal,
  resolveM365Requester,
  selectM365Mailbox,
} from "./m365-mail.js";

const alice = "alice@cellect.ai",
  bob = "bob@cellect.ai";
function config(auditLog = "/unwritable-audit\0") {
  return {
    m365Mail: {
      agents: ["cellect-fi-user", "cellect-fi-admin", "cellect-main"],
      requesters: { UALICE12345: alice },
      superadminOwners: [alice],
      crossMailboxDomains: ["cellect.ai"],
      auditLog,
      superadminConnections: {
        [alice]: {
          clientId: "client",
          tenantId: "tenant",
          tokenCachePath: "/superadmin/alice/cache.json",
        },
      },
      connections: {
        [alice]: {
          clientId: "client",
          tenantId: "tenant",
          tokenCachePath: "/connections/alice/cache.json",
        },
        [bob]: {
          clientId: "client",
          tenantId: "tenant",
          tokenCachePath: "/connections/bob/cache.json",
        },
      },
    },
  };
}

test("account discovery verifies only the requester and distinguishes SMTP aliases from contact addresses", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-account-"));
  try {
    for (const agentId of ["cellect-fi-user", "cellect-fi-admin"]) {
      const calls = [];
      const tool = createM365MailTool(
        {},
        { agentId },
        {
          config: config(path.join(dir, "audit.jsonl")),
          resolveRequester: async () => ({ email: alice, tier: "admin" }),
          graphToken: async () => "synthetic",
          fetch: async (url) => {
            calls.push(url);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                mail: alice,
                userPrincipalName: alice,
                proxyAddresses: [
                  "SMTP:" + alice,
                  "smtp:alias@cellect.ai",
                  "SIP:not-an-email-alias@cellect.ai",
                ],
                otherMails: ["contact@example.com"],
              }),
            };
          },
        },
      );
      const result = (await tool.execute("account", { action: "account" })).details;
      assert.equal(result.mailbox, alice);
      assert.equal(result.connected, true);
      assert.deepEqual(result.aliases, ["alias@cellect.ai"]);
      assert.deepEqual(result.otherContactEmails, ["contact@example.com"]);
      assert.ok(calls.every((url) => url.includes("/me?") && !url.includes("/messages")));
      assert.ok(!JSON.stringify(result).includes(bob));
    }
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-main" },
      {
        config: config(path.join(dir, "audit.jsonl")),
        resolveRequester: async () => ({ email: alice, tier: "superadmin" }),
        graphToken: async () => {
          throw new Error("must not fetch token");
        },
      },
    );
    await assert.rejects(
      tool.execute("cross", { action: "account", targetMailbox: bob }),
      /only the current requester/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("both Fi tiers select only the verified requester's connection for own and shared mailboxes", () => {
  for (const agentId of ["cellect-fi-user", "cellect-fi-admin"])
    for (const email of [alice, bob]) {
      const requester = { email, tier: agentId === "cellect-fi-admin" ? "admin" : "user" };
      assert.equal(selectM365Mailbox(config().m365Mail, { agentId }, requester).mailbox, email);
      const selected = selectM365Mailbox(
        config().m365Mail,
        { agentId },
        requester,
        email === alice ? bob : alice,
      );
      assert.equal(selected.crossMailbox, true);
      assert.equal(
        selected.connection.tokenCachePath,
        `/connections/${email === alice ? "alice" : "bob"}/cache.json`,
      );
    }
});

test("shared mailbox selection never borrows a target or legacy Superadmin connection", () => {
  const context = { agentId: "cellect-main" },
    requester = { email: alice, tier: "superadmin" };
  assert.equal(selectM365Mailbox(config().m365Mail, context, requester, bob).crossMailbox, true);
  assert.equal(
    selectM365Mailbox(config().m365Mail, context, requester, bob).connection.tokenCachePath,
    "/connections/alice/cache.json",
  );
  assert.equal(
    selectM365Mailbox(config().m365Mail, context, requester, "shared@external.example").connection
      .tokenCachePath,
    "/connections/alice/cache.json",
  );
  const disconnected = config().m365Mail;
  delete disconnected.connections[alice];
  assert.throws(() => selectM365Mailbox(disconnected, context, requester, bob), /not connected/);
  assert.throws(
    () =>
      selectM365Mailbox(
        config().m365Mail,
        { agentId: "cellect-fi-user" },
        { email: "new@cellect.ai", tier: "user" },
      ),
    /not connected/,
  );
});

test("Matrix identity comes from current event, account, environment, tenant and agent proof", async () => {
  const previous = process.env.FI_THREADS_ENV_BY_ACCOUNT;
  process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ terraadmin: "prod" });
  try {
    const api = {
      config: {
        plugins: {
          entries: {
            "fi-user": {
              config: {
                baseUrl: "https://fi.test/fi",
                brokerTokenEnv: "synthetic-bearer",
                matrixTenantOrgId: "terra",
              },
            },
          },
        },
      },
    };
    const ctx = {
      agentId: "cellect-fi-admin",
      messageChannel: "matrix",
      requesterSenderId: "@alice:matrix.test",
      nativeChannelId: "!room:matrix.test",
      currentMessageId: "$event",
      agentAccountId: "terraadmin",
    };
    const proof = {
      ok: true,
      agentId: ctx.agentId,
      orgId: "terra",
      googleRequester: {
        matrixUserId: ctx.requesterSenderId,
        email: alice,
        policy: "own-accounts",
        tier: "admin",
      },
    };
    let sent;
    const fetch = async (_url, req) => {
      sent = JSON.parse(req.body);
      return { ok: true, json: async () => proof };
    };
    assert.equal((await resolveM365Requester(api, config(), ctx, { fetch })).email, alice);
    assert.deepEqual(sent, {
      roomId: ctx.nativeChannelId,
      eventId: "$event",
      agentId: ctx.agentId,
      recheck: true,
      googleRequester: "own-accounts",
    });
    for (const patch of [
      { orgId: "shape" },
      { agentId: "cellect-main" },
      { googleRequester: { ...proof.googleRequester, matrixUserId: "@bob:matrix.test" } },
    ]) {
      await assert.rejects(
        resolveM365Requester(api, config(), ctx, {
          fetch: async () => ({ ok: true, json: async () => ({ ...proof, ...patch }) }),
        }),
        M365MailRefusal,
      );
    }
    await assert.rejects(
      resolveM365Requester(api, config(), { ...ctx, currentMessageId: undefined }, { fetch }),
      M365MailRefusal,
    );
    await assert.rejects(
      resolveM365Requester(api, config(), { ...ctx, agentAccountId: "other" }, { fetch }),
      M365MailRefusal,
    );
  } finally {
    if (previous === undefined) delete process.env.FI_THREADS_ENV_BY_ACCOUNT;
    else process.env.FI_THREADS_ENV_BY_ACCOUNT = previous;
  }
});

test("the provider confirms cache ownership before messages, uses /me and never sends mail", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-own-"));
  try {
    const calls = [],
      cfg = config(path.join(dir, "audit.jsonl"));
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-fi-user" },
      {
        config: cfg,
        resolveRequester: async () => ({ email: bob, tier: "user" }),
        graphToken: async () => "synthetic",
        fetch: async (url, init) => {
          calls.push({ url, method: init.method ?? "GET" });
          return {
            ok: true,
            json: async () => (url.includes("/me?") ? { mail: bob } : { value: [] }),
          };
        },
      },
    );
    assert.equal(
      (await tool.execute("read", { action: "search", query: "agenda" })).details.mailbox,
      bob,
    );
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes("/me?"));
    assert.ok(calls[1].url.includes("/me/messages?"));
    assert.ok(calls.every((call) => call.method === "GET"));
    let reads = 0;
    const wrong = createM365MailTool(
      {},
      { agentId: "cellect-fi-admin" },
      {
        config: cfg,
        resolveRequester: async () => ({ email: bob, tier: "admin" }),
        graphToken: async () => "synthetic",
        fetch: async () => {
          reads++;
          return { ok: true, json: async () => ({ mail: alice }) };
        },
      },
    );
    await assert.rejects(
      wrong.execute("wrong", { action: "search", query: "x" }),
      /different account/,
    );
    assert.equal(reads, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("revocation, changed requester and unconnected users fail before message disclosure", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-revoke-"));
  try {
    let checks = 0,
      reads = 0;
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-fi-admin" },
      {
        config: config(path.join(dir, "audit.jsonl")),
        resolveRequester: async () => {
          if (++checks > 2) throw new M365MailRefusal("revoked");
          return { email: alice, tier: "admin" };
        },
        graphToken: async () => "synthetic",
        fetch: async () => {
          reads++;
          return { ok: true, json: async () => ({ mail: alice }) };
        },
      },
    );
    await assert.rejects(tool.execute("revoked", { action: "search", query: "x" }), /revoked/);
    assert.equal(reads, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("requester-bound M365 reads preserve a linked document destination", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-linked-doc-"));
  try {
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-fi-admin" },
      {
        config: config(path.join(dir, "audit.jsonl")),
        resolveRequester: async () => ({ email: alice, tier: "admin" }),
        graphToken: async () => "synthetic",
        fetch: async (url) => ({
          ok: true,
          status: 200,
          json: async () =>
            url.includes("/me?")
              ? { mail: alice }
              : {
                  value: [
                    {
                      id: "message-fixture-id",
                      body: {
                        contentType: "html",
                        content:
                          '<a href="https://docs.example.test/approved.pdf">Approved set</a>',
                      },
                      hasAttachments: false,
                    },
                  ],
                },
        }),
      },
    );
    const result = await tool.execute("read-link", {
      action: "read",
      internetMessageId: "<fixture@example.test>",
    });
    assert.equal(result.details.body, "Approved set (https://docs.example.test/approved.pdf)");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("native tool dispatch writes only the current owner's mailbox and rechecks before POST", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-dispatch-"));
  try {
    let checks = 0,
      posts = 0,
      revoked = false;
    const saved = {
      id: "immutable-draft-id",
      isDraft: true,
      changeKey: "revision",
      from: { emailAddress: { address: bob } },
    };
    const tool = createM365MailTool(
      {},
      { agentId: "cellect-fi-admin" },
      {
        config: config(path.join(dir, "audit.jsonl")),
        graphToken: async () => "synthetic",
        resolveRequester: async () => {
          checks++;
          if (revoked) throw new Error("revoked");
          return { email: bob, tier: "admin" };
        },
        fetch: async (url, init) => {
          assert.equal(init.headers.Prefer, 'IdType="ImmutableId"');
          assert.equal(init.redirect, "error");
          assert.ok(!url.includes("/users/"));
          if (url.includes("/me?")) return { ok: true, json: async () => ({ mail: bob }) };
          if (init.method === "POST") {
            posts++;
            Object.assign(saved, JSON.parse(init.body));
          }
          return { ok: true, status: 200, json: async () => saved };
        },
      },
    );
    const input = {
      action: "draft",
      operationId: "native_dispatch_0001",
      subject: "Reviewed",
      to: [alice],
      bodyText: "First.\n\nSecond.",
    };
    assert.equal((await tool.execute("create", input)).details.sent, false);
    assert.equal(posts, 1);
    assert.ok(checks >= 5);
    revoked = true;
    await assert.rejects(tool.execute("retry", input), /revoked/);
    assert.equal(posts, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("user downloads an original attachment into the native file handoff without exposing bytes or credentials", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-download-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("original attachment\n");
  const calls = [],
    registered = [],
    requests = [];
  let importResult,
    refuseCapture = false,
    retireAfterImport = false;
  let providerBytes = bytes,
    attachmentName = "original.txt",
    contentType = "text/plain";
  let retired = false;
  const context = {
    agentId: "cellect-fi-user",
    messageChannel: "slack",
    requesterSenderId: "UALICE12345",
    assertInvocationCurrent() {
      if (retired) throw new Error("Invocation retired");
    },
  };
  let factory;
  const api = {
    registerTool(fn) {
      factory = fn;
    },
    runtime: {
      channel: {
        runtimeContexts: {
          get({ channelId, capability }) {
            assert.equal(channelId, "slack");
            assert.equal(capability, "fi-file-artifacts");
            return {
              protocol: "fi-file-artifacts-v1",
              capture(ctx, request) {
                assert.equal(ctx.requesterSenderId, context.requesterSenderId);
                requests.push(request);
                if (refuseCapture) throw new Error("refused before download");
                return {
                  async registerDownload(file) {
                    registered.push(file);
                    if (retireAfterImport) retired = true;
                    return (
                      importResult ?? {
                        artifactId: "ga_native-file",
                        sha256: "digest",
                        status: "downloaded_not_filed",
                      }
                    );
                  },
                };
              },
            };
          },
        },
      },
    },
  };
  const cfg = config(path.join(dir, "audit.jsonl"));
  const tokenCachePath = path.join(dir, "cache.json");
  await fs.writeFile(
    tokenCachePath,
    sealCache(
      {
        AccessToken: {
          one: {
            client_id: "client",
            target: "Mail.Read",
            secret: "synthetic-secret",
            expires_on: String(Date.now() / 1000 + 3600),
          },
        },
        RefreshToken: { one: { client_id: "client", secret: "synthetic-refresh" } },
      },
      null,
      Date.now(),
    ),
  );
  cfg.m365Mail.connections[alice].tokenCachePath = tokenCachePath;
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET" });
    if (url.includes("/me?")) return Response.json({ mail: alice });
    if (url.endsWith("/$value")) return new Response(providerBytes);
    return Response.json({
      value: [
        { id: "attachment-123", name: attachmentName, contentType, size: providerBytes.length },
      ],
    });
  });
  plugin.register(api);
  const tools = factory({
    ...context,
    config: {
      plugins: { entries: { "cellect-requester-google": { config: { ...cfg, agents: [] } } } },
    },
  });
  const tool = tools.find((tool) => tool.name === "m365_mail");
  assert.ok(tool);
  assert.ok(tool.parameters.properties.action.enum.includes("download_attachment"));
  const result = await tool.execute("download", {
    action: "download_attachment",
    messageId: "message-123",
    attachmentId: "attachment-123",
  });
  assert.equal(result.details.artifactId, "ga_native-file");
  assert.equal(result.details.status, "downloaded_not_filed");
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0].bytes, bytes);
  assert.deepEqual(registered[0].origin, {
    provider: "microsoft365",
    mailbox: alice,
    messageId: "message-123",
    attachmentId: "attachment-123",
  });
  assert.deepEqual(requests, [{ importTo: undefined }]);
  // Fi-admin names the Fi owner up front; the handoff sees it before anything is fetched.
  const importTo = {
    objectType: "project",
    objectSlug: "montgomery",
    category: "correspondence",
    dateDoc: "2026-10-28",
  };
  const fetchesBefore = calls.length;
  importResult = { status: "imported_to_fi", documentId: "doc-1", sha256: "digest" };
  const imported = await tool.execute("import", {
    action: "download_attachment",
    messageId: "message-123",
    attachmentId: "attachment-123",
    importTo,
  });
  assert.deepEqual(requests[1], { importTo });
  assert.ok(calls.length > fetchesBefore);
  assert.equal(imported.details.documentId, "doc-1");
  assert.equal(imported.details.artifactId, undefined);
  const audited = (await fs.readFile(cfg.m365Mail.auditLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(audited.at(-1).phase, "attachment-downloaded");
  assert.equal(audited.at(-1).documentId, "doc-1");
  // A re-check that fails after Fi holds the document still names it.
  retireAfterImport = true;
  await assert.rejects(
    tool.execute("recheck", {
      action: "download_attachment",
      messageId: "message-123",
      attachmentId: "attachment-123",
      importTo,
    }),
    /as document doc-1.*do not import it again/,
  );
  retireAfterImport = false;
  retired = false;
  importResult = undefined;
  registered.splice(1);
  // A refusing handoff means the attachment is never fetched.
  refuseCapture = true;
  const fetches = calls.length;
  await assert.rejects(
    tool.execute("refused", {
      action: "download_attachment",
      messageId: "message-123",
      attachmentId: "attachment-123",
      importTo,
    }),
    /refused before download/,
  );
  assert.ok(
    !calls.slice(fetches).some((call) => call.url.includes("/attachments")),
    "no attachment fetch after a refused handoff",
  );
  refuseCapture = false;
  assert.ok(calls.every((call) => call.method === "GET" && !call.url.includes("/users/")));
  assert.ok(!JSON.stringify(result).includes("synthetic-secret"));
  assert.ok(!JSON.stringify(result).includes(bytes.toString("base64")));
  await tool.execute("shared-mailbox", {
    action: "download_attachment",
    targetMailbox: bob,
    messageId: "message-123",
    attachmentId: "attachment-123",
  });
  assert.equal(
    registered.at(-1).origin.mailbox,
    bob,
    "shared attachment provenance retains its actual mailbox",
  );
  registered.splice(1);
  attachmentName = "outer.eml";
  contentType = "message/rfc822";
  providerBytes = Buffer.from(
    [
      "From: sender@example.com",
      "Subject: OUTER",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      "Content-Type: text/plain",
      "",
      "Outer body",
      "--outer",
      "Content-Type: message/rfc822",
      'Content-Disposition: attachment; filename="inner.eml"',
      "",
      "From: inner@example.com",
      "Subject: INNER",
      "MIME-Version: 1.0",
      "Content-Type: text/plain",
      "",
      "Inner body",
      "--outer--",
      "",
    ].join("\r\n"),
  );
  await assert.rejects(
    tool.execute("nested-container", {
      action: "download_attachment",
      messageId: "message-123",
      attachmentId: "attachment-123",
      attachmentPath: [2],
    }),
    /nested email container/,
  );
  assert.equal(registered.length, 1, "never register outer bytes as the requested inner message");
  retired = true;
  await assert.rejects(
    tool.execute("retired", {
      action: "download_attachment",
      messageId: "message-123",
      attachmentId: "attachment-123",
    }),
    /retired/,
  );
  assert.equal(registered.length, 1);
});
