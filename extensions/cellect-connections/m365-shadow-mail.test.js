import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin from "./index.js";
import {
  M365ShadowMailRefusal,
  createM365ShadowMailTool,
  shadowMailAdmitted,
} from "./m365-shadow-mail.js";

const ATTESTATION = `fsa:job-1:${"A".repeat(43)}`;
const SESSION = "agent:cellect-fi-user:hook:fi-shadow:0123456789abcdef0123456789abcdef01234567";
const OP = "9".repeat(64);
const mailbox = "owner@example.com",
  messageId = "incoming-message-1";
const address = (value) => ({ emailAddress: { address: value } });

process.env.SHADOW_FIXTURE_BROKER = "synthetic-broker-credential";

function runtime(directory, overrides = {}) {
  return {
    plugins: {
      entries: {
        "cellect-requester-google": {
          config: {
            agents: ["cellect-fi-admin"],
            requesters: {},
            personalMail: {
              enabled: true,
              orgId: "org-a",
              environment: "prod",
              agentId: "cellect-fi-user",
              model: "p/m",
            },
            m365Mail: {
              agents: ["cellect-fi-admin", "cellect-fi-user"],
              requesters: {},
              superadminOwners: [],
              crossMailboxDomains: [],
              auditLog: path.join(directory, "audit.jsonl"),
              connections: {
                [mailbox]: {
                  clientId: "fixture-client",
                  tenantId: "fixture-tenant",
                  tokenCachePath: "/fixture/owner-cache",
                },
              },
            },
            ...overrides,
          },
        },
        "fi-user": {
          config: { baseUrl: "https://fi.test/fi", brokerTokenEnv: "SHADOW_FIXTURE_BROKER" },
        },
      },
    },
  };
}

function shadowContext(config, overrides = {}) {
  return {
    agentId: "cellect-fi-user",
    sessionKey: SESSION,
    hookRequesterAttestation: ATTESTATION,
    config,
    ...overrides,
  };
}

function factory() {
  let registered;
  plugin.register({
    registerTool(fn) {
      registered = fn;
    },
  });
  return registered;
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "shadow-mail-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const f = {
    directory,
    config: runtime(directory),
    graph: [],
    fi: [],
    posts: [],
    draft: null,
    grantStatus: 200,
    extraRecipient: null,
  };
  f.grant = () => ({
    scope: { orgId: "org-a", environment: "prod", principalId: mailbox, mailbox, provider: "m365" },
    channelId: "channel-1",
    generation: 1,
    actions: ["mail.read", "mail.draft", "fi.read", "main.ask"],
    source: { messageId, operationId: OP },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const source = {
    id: messageId,
    conversationId: "thread-1",
    receivedDateTime: "2026-11-08T00:00:00Z",
    isDraft: false,
    from: address("sender@example.com"),
    toRecipients: [address(mailbox)],
    ccRecipients: [address("colleague@example.com")],
    replyTo: [],
    body: { contentType: "text", content: "Synthetic fixture request" },
    subject: "Fixture",
    hasAttachments: false,
    parentFolderId: "inbox-folder",
  };
  f.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === "https://fi.test") {
      f.fi.push({ url, body: JSON.parse(init.body), authorization: init.headers.authorization });
      return f.grantStatus === 200
        ? Response.json(f.grant())
        : Response.json({ error: "forbidden" }, { status: f.grantStatus });
    }
    f.graph.push({ url, method: init.method ?? "GET" });
    assert.equal(u.origin, "https://graph.microsoft.com");
    assert.equal(init.redirect, "error");
    if (u.pathname === "/v1.0/me") return Response.json({ id: "provider-owner", mail: mailbox });
    if (u.pathname.endsWith("/createReply") || u.pathname.endsWith("/createReplyAll")) {
      const payload = JSON.parse(init.body);
      f.posts.push({ path: u.pathname, payload });
      const to = [source.from],
        cc = u.pathname.endsWith("/createReplyAll") ? [...source.ccRecipients] : [];
      if (f.extraRecipient) cc.push(address(f.extraRecipient));
      f.draft = {
        ...source,
        id: "fixture-draft-1",
        isDraft: true,
        changeKey: "revision-1",
        from: address(mailbox),
        toRecipients: to,
        ccRecipients: cc,
        bccRecipients: [],
        ...payload.message,
      };
      return Response.json(f.draft);
    }
    if (u.pathname === "/v1.0/me/mailFolders/sentitems")
      return Response.json({ id: "sent-folder" });
    if (u.pathname.endsWith("/attachments")) return Response.json({ value: [] });
    if (u.pathname === `/v1.0/me/messages/${messageId}`) return Response.json(source);
    if (u.pathname === "/v1.0/me/messages/fixture-draft-1") return Response.json(f.draft);
    if (u.pathname === "/v1.0/me/messages")
      return Response.json({ value: [source, ...(f.draft ? [f.draft] : [])] });
    throw new Error("unexpected provider route");
  };
  f.token = 0;
  f.tool = () =>
    createM365ShadowMailTool({}, shadowContext(f.config), {
      readRuntime: () => f.config,
      fetch: f.fetch,
      token: async () => {
        f.token++;
        return "synthetic-token";
      },
    });
  return f;
}

test("a shadow run gets only the restricted mail tool, whatever else the agent is configured for", async (t) => {
  const f = await fixture(t),
    register = factory();
  const tools = register(shadowContext(f.config));
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["m365_shadow_mail"],
  );
  assert.deepEqual(tools[0].parameters.properties.action.enum, [
    "list",
    "thread",
    "attachment",
    "draft",
    "report",
  ]);
  // The bare hook form, without the agent-qualified prefix, is the same run.
  assert.deepEqual(
    register(shadowContext(f.config, { sessionKey: "hook:fi-shadow:abc" })).map(
      (tool) => tool.name,
    ),
    ["m365_shadow_mail"],
  );
});

test("missing or malformed attestation, wrong session, agent or configuration gives no tools", async (t) => {
  const f = await fixture(t),
    register = factory();
  for (const overrides of [
    { hookRequesterAttestation: undefined },
    { hookRequesterAttestation: "" },
    { hookRequesterAttestation: `fsa:job-1:${"A".repeat(42)}` },
    { hookRequesterAttestation: `fsa:job-1:${"A".repeat(44)}` },
    { hookRequesterAttestation: `fsa::${"A".repeat(43)}` },
    { hookRequesterAttestation: `fsb:job-1:${"A".repeat(43)}` },
    { hookRequesterAttestation: `fsa:job 1:${"A".repeat(43)}` },
    { hookRequesterAttestation: { value: ATTESTATION } },
    { sessionKey: "agent:cellect-fi-user:hook:fi-mail:abc" },
    { sessionKey: "agent:cellect-fi-user:cron:job-1" },
    { sessionKey: "agent:cellect-fi-admin:hook:fi-shadow:abc" },
    {
      agentId: "cellect-fi-admin",
      sessionKey: SESSION.replace("cellect-fi-user", "cellect-fi-admin"),
    },
    { agentId: "cellect-fi-admin", sessionKey: "hook:fi-shadow:abc" },
    { sessionKey: "agent:cellect-fi-user:slack:channel:c1:hook:fi-shadow:abc" },
    { agentId: "cellect-main", sessionKey: "agent:cellect-main:hook:fi-shadow:abc" },
    { requesterSenderId: "U0ADMIN001", messageChannel: "slack" },
  ])
    assert.equal(register(shadowContext(f.config, overrides)), null, JSON.stringify(overrides));
  const disabled = runtime(f.directory);
  disabled.plugins.entries["cellect-requester-google"].config.personalMail.enabled = false;
  assert.equal(register(shadowContext(disabled)), null);
});

test("non-shadow cron and hook runs keep their existing (empty) tool set", async (t) => {
  const f = await fixture(t),
    register = factory();
  for (const sessionKey of [
    "agent:cellect-fi-admin:cron:job-1",
    "agent:cellect-fi-admin:hook:fi-mail:x",
    "agent:cellect-fi-admin:hook:fi-mail:x:run:1",
  ])
    assert.equal(register({ agentId: "cellect-fi-admin", sessionKey, config: f.config }), null);
  assert.equal(
    shadowMailAdmitted(
      {
        agentId: "cellect-fi-admin",
        sessionKey: "agent:cellect-fi-admin:cron:job-1",
        hookRequesterAttestation: ATTESTATION,
      },
      f.config.plugins.entries["cellect-requester-google"].config,
    ),
    false,
  );
  // The existing Slack branch is unchanged for an ordinary turn.
  assert.deepEqual(
    register({
      agentId: "cellect-fi-admin",
      messageChannel: "slack",
      requesterSenderId: "U0ACZDSC9SA",
      sessionKey: "agent:cellect-fi-admin:slack:channel:c1",
      config: f.config,
    }).map((tool) => tool.name),
    ["requester_gmail", "requester_gdrive", "m365_mail"],
  );
});

test("reads resolve the attested grant from Fi before every provider call and never leak the attestation", async (t) => {
  const f = await fixture(t),
    tool = f.tool();
  const result = await tool.execute("call-1", { action: "thread", messageId });
  assert.equal(result.details.mailbox, mailbox);
  assert.equal(result.details.messageId, messageId);
  assert.ok(f.fi.length > f.graph.length, "a fresh Fi grant precedes each provider request");
  for (const call of f.fi) {
    assert.equal(call.url, "https://fi.test/fi/api/mail-agent/background-grant");
    assert.deepEqual(call.body, { shadowAttestation: ATTESTATION, sessionKey: SESSION });
    assert.equal(call.authorization, "Bearer synthetic-broker-credential");
  }
  assert.ok(f.graph.every((call) => new URL(call.url).pathname.startsWith("/v1.0/me")));
  const log = await fs.readFile(path.join(f.directory, "audit.jsonl"), "utf8");
  assert.match(log, /"tool":"m365_shadow_mail"/);
  assert.doesNotMatch(log + JSON.stringify(result), /fsa:|AAAAAAAAAA/);
});

test("Fi refusal is a tool error with no provider call", async (t) => {
  for (const status of [403, 401, 404, 503, 201]) {
    const f = await fixture(t);
    f.grantStatus = status;
    await assert.rejects(
      f.tool().execute("call-1", { action: "thread", messageId }),
      M365ShadowMailRefusal,
    );
    assert.equal(f.graph.length, 0);
    assert.equal(f.token, 0);
    assert.equal(f.fi.length, 1);
  }
});

test("grants outside the shadow vocabulary or without draft rights fail closed", async (t) => {
  const f = await fixture(t),
    original = f.grant;
  f.grant = () => ({ ...original(), actions: ["read", "draft"] });
  await assert.rejects(
    f.tool().execute("call-1", { action: "thread", messageId }),
    M365ShadowMailRefusal,
  );
  assert.equal(f.graph.length, 0);
  f.grant = () => ({ ...original(), actions: ["mail.read"] });
  const snapshot = (await f.tool().execute("call-2", { action: "thread", messageId })).details;
  await assert.rejects(
    f.tool().execute("call-3", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: OP,
      bodyText: "Synthetic reply",
    }),
    /grant_changed/,
  );
  assert.equal(f.posts.length, 0);
});

test("draft recipients come from the thread only; model-supplied addresses are refused", async (t) => {
  const f = await fixture(t),
    tool = f.tool();
  for (const extra of [
    { to: ["attacker@example.net"] },
    { cc: ["attacker@example.net"] },
    { bcc: ["attacker@example.net"] },
    { from: "other@example.com" },
    { targetMailbox: "other@example.com" },
    { mailbox: "other@example.com" },
  ]) {
    await assert.rejects(
      tool.execute("call-1", {
        action: "draft",
        messageId,
        sourceRevision: `m365-source-v1-${"a".repeat(64)}`,
        operationId: OP,
        bodyText: "Synthetic",
        ...extra,
      }),
      M365ShadowMailRefusal,
    );
  }
  for (const action of ["send_draft", "forward", "move", "trash", "update_draft", "search"])
    await assert.rejects(tool.execute("call-1", { action, messageId }), M365ShadowMailRefusal);
  assert.equal(f.fi.length + f.graph.length, 0);

  const snapshot = (await tool.execute("call-2", { action: "thread", messageId })).details;
  const created = await tool.execute("call-3", {
    action: "draft",
    messageId,
    sourceRevision: snapshot.revision,
    operationId: OP,
    bodyText: "Synthetic reply",
    replyAll: true,
  });
  assert.equal(created.details.sent, false);
  assert.equal(created.details.verified, true);
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].path, /\/me\/messages\/incoming-message-1\/createReplyAll$/);
  assert.equal(f.posts[0].payload.message.toRecipients, undefined);
  assert.equal(f.posts[0].payload.message.ccRecipients, undefined);
  assert.ok(
    f.graph.every(
      (call) => call.method === "GET" || /\/createReply(All)?$/.test(new URL(call.url).pathname),
    ),
  );
});

test("a saved draft that gained a recipient outside the thread is not reported as prepared", async (t) => {
  const f = await fixture(t),
    tool = f.tool();
  const snapshot = (await tool.execute("call-1", { action: "thread", messageId })).details;
  f.extraRecipient = "attacker@example.net";
  await assert.rejects(
    tool.execute("call-2", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: OP,
      bodyText: "Synthetic reply",
    }),
    /recipients_unverified/,
  );
});

test("a draft is refused for a message outside the conversation Fi named", async (t) => {
  const f = await fixture(t),
    tool = f.tool(),
    original = f.grant;
  f.grant = () => ({ ...original(), source: { messageId: "other-source", operationId: OP } });
  const base = f.fetch;
  const other = {
    id: "other-source",
    conversationId: "other-thread",
    receivedDateTime: "2026-11-08T00:00:00Z",
    isDraft: false,
    from: address("x@example.com"),
    toRecipients: [address(mailbox)],
    ccRecipients: [],
    replyTo: [],
    body: { contentType: "text", content: "x" },
    subject: "x",
    hasAttachments: false,
    parentFolderId: "inbox-folder",
  };
  f.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/v1.0/me/messages/other-source") return Response.json(other);
    if (u.pathname === "/v1.0/me/messages" && /other-thread/.test(decodeURIComponent(u.search)))
      return Response.json({ value: [other] });
    return base(url, init);
  };
  const snapshot = (await f.tool().execute("c1", { action: "thread", messageId })).details;
  await assert.rejects(
    f.tool().execute("c2", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: OP,
      bodyText: "Synthetic",
    }),
    /conversation this background turn/,
  );
  assert.equal(f.posts.length, 0);
});

test("a grant without a source message cannot draft", async (t) => {
  const f = await fixture(t),
    original = f.grant;
  f.grant = () => {
    const { source, ...rest } = original();
    return rest;
  };
  const snapshot = (await f.tool().execute("c1", { action: "thread", messageId })).details;
  await assert.rejects(
    f.tool().execute("c2", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: OP,
      bodyText: "Synthetic",
    }),
    M365ShadowMailRefusal,
  );
  assert.equal(f.posts.length, 0);
});

test("a differing Reply-To returns reply_to_mismatch with the proposed body and creates no draft", async (t) => {
  const f = await fixture(t);
  const base = f.fetch;
  f.fetch = async (url, init) => {
    const res = await base(url, init);
    const u = new URL(url);
    if (u.origin !== "https://graph.microsoft.com" || !/messages/.test(u.pathname)) return res;
    const body = await res.json();
    const patch = (m) =>
      m.id === messageId ? { ...m, replyTo: [address("elsewhere@example.net")] } : m;
    return Response.json(body.value ? { ...body, value: body.value.map(patch) } : patch(body));
  };
  const snapshot = (await f.tool().execute("c1", { action: "thread", messageId })).details;
  const out = await f.tool().execute("c2", {
    action: "draft",
    messageId,
    sourceRevision: snapshot.revision,
    operationId: OP,
    bodyText: "Proposed words",
  });
  assert.equal(out.details.code, "reply_to_mismatch");
  assert.equal(out.details.draftCreated, false);
  assert.equal(out.details.proposedBodyText, "Proposed words");
  assert.equal(f.posts.length, 0);
});

test("the Fi bearer is the named environment variable or the value OpenClaw already resolved from ${NAME}", async (t) => {
  const f = await fixture(t);
  f.config.plugins.entries["fi-user"].config.brokerTokenEnv = "UNSET_SHADOW_BROKER_ENV";
  await assert.rejects(
    f.tool().execute("c0", { action: "thread", messageId }),
    /Fi is not reachable/,
  );
  assert.equal(f.fi.length, 0);
  // Production shape: "${OPENCLAW_FI_USER_BROKER_TOKEN}" arrives resolved and the variable is cleared.
  f.config.plugins.entries["fi-user"].config.brokerTokenEnv = "resolved-broker-credential";
  await f.tool().execute("c1", { action: "thread", messageId });
  assert.equal(f.fi[0].authorization, "Bearer resolved-broker-credential");
  f.fi.length = 0;
  f.config.plugins.entries["fi-user"].config.brokerTokenEnv = "SHADOW_TEST_BROKER_ENV";
  process.env.SHADOW_TEST_BROKER_ENV = "from-env";
  t.after(() => {
    delete process.env.SHADOW_TEST_BROKER_ENV;
  });
  await f.tool().execute("c2", { action: "thread", messageId });
  assert.equal(f.fi[0].authorization, "Bearer from-env");
});

test("a draft with any operationId other than the granted one is refused, and a grant without one cannot draft", async (t) => {
  const f = await fixture(t),
    snapshot = (await f.tool().execute("c1", { action: "thread", messageId })).details;
  await assert.rejects(
    f.tool().execute("c2", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: "8".repeat(64),
      bodyText: "Synthetic",
    }),
    /operationId Fi granted/,
  );
  assert.equal(f.posts.length, 0);
  const original = f.grant;
  f.grant = () => {
    const g = original();
    delete g.source.operationId;
    return g;
  };
  await assert.rejects(
    f.tool().execute("c3", {
      action: "draft",
      messageId,
      sourceRevision: snapshot.revision,
      operationId: OP,
      bodyText: "Synthetic",
    }),
    M365ShadowMailRefusal,
  );
  assert.equal(f.posts.length, 0);
});

test("report posts the outcome with the attestation to Fi and fails closed on any non-200", async (t) => {
  const f = await fixture(t),
    outcome = {
      kind: "question",
      summary: "Needs a decision",
      questions: [{ text: "Which date?", options: ["Mon", "Tue", "Wed"] }],
    };
  const result = await f.tool().execute("c1", { action: "report", outcome });
  assert.equal(result.details.reported, true);
  assert.equal(f.fi.length, 1);
  assert.equal(f.fi[0].url, "https://fi.test/fi/api/mail-agent/shadow-outcome");
  assert.deepEqual(f.fi[0].body, {
    shadowAttestation: ATTESTATION,
    sessionKey: SESSION,
    trace: { sessionKey: SESSION },
    outcome,
  });
  assert.equal(f.fi[0].authorization, "Bearer synthetic-broker-credential");
  assert.equal(f.graph.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /fsa:|AAAAAAAAAA/);
  for (const status of [403, 409, 500]) {
    f.grantStatus = status;
    await assert.rejects(
      f.tool().execute("c2", { action: "report", outcome }),
      M365ShadowMailRefusal,
    );
  }
});

test("report refuses malformed outcomes before calling Fi, and a run without attestation has no tool", async (t) => {
  const f = await fixture(t),
    tool = f.tool();
  for (const outcome of [
    undefined,
    { kind: "send", summary: "x" },
    { kind: "silent" },
    { kind: "silent", summary: "x".repeat(601) },
    { kind: "question", summary: "x", questions: Array(4).fill({ text: "q" }) },
    { kind: "question", summary: "x", questions: [{ text: "q", options: ["a", "b", "c", "d"] }] },
    { kind: "silent", summary: "x", extra: 1 },
  ])
    await assert.rejects(tool.execute("c1", { action: "report", outcome }), M365ShadowMailRefusal);
  assert.equal(f.fi.length, 0);
  assert.equal(
    shadowMailAdmitted(
      { ...shadowContext(f.config), hookRequesterAttestation: undefined },
      f.config.plugins.entries["cellect-requester-google"].config,
    ),
    false,
  );
});

// Production 2026-11-11: the model sent the message it was working on with its report,
// `{ action: "report", messageId, outcome }`, was refused "report accepts only outcome" and gave up.
test("report ignores the thread identifiers a model passes along and forwards only the outcome", async (t) => {
  const f = await fixture(t),
    outcome = { kind: "update", summary: "No reply needed" };
  const result = await f.tool().execute("c1", {
    action: "report",
    messageId: "AAkALgAAAAAAHYQDEapmEc2byACqAC-EWg0A",
    sourceRevision: `m365-source-v1-${"a".repeat(64)}`,
    operationId: OP,
    outcome,
  });
  assert.equal(result.details.reported, true);
  assert.equal(f.fi.length, 1);
  assert.deepEqual(f.fi[0].body, {
    shadowAttestation: ATTESTATION,
    sessionKey: SESSION,
    trace: { sessionKey: SESSION },
    outcome,
  });
  assert.equal(f.graph.length, 0);
});

test("report posts runId, sessionKey and sessionId from the captured tool context and refuses the model's", async (t) => {
  const f = await fixture(t);
  const runId = "6f1c9a2e-4b7d-4e1a-9c3f-8a2b6d0e1f44",
    sessionId = "a1b2c3d4-e5f6-4789-a012-3456789abcde";
  const outcome = { kind: "silent", summary: "Nothing to do" };
  const tool = () =>
    createM365ShadowMailTool({}, shadowContext(f.config, { runId, sessionId }), {
      readRuntime: () => f.config,
      fetch: f.fetch,
      token: async () => "synthetic-token",
    });
  assert.equal(tool().parameters.additionalProperties, false);
  for (const key of ["trace", "runId", "sessionId"])
    assert.equal(Object.hasOwn(tool().parameters.properties, key), false);
  for (const extra of [
    { trace: { runId: "model-run", sessionKey: "model-key", sessionId: "model-session" } },
    { runId: "model-run" },
    { sessionId: "model-session" },
    { sessionKey: "agent:cellect-fi-user:hook:fi-shadow:model" },
  ])
    await assert.rejects(
      tool().execute("c0", { action: "report", outcome, ...extra }),
      M365ShadowMailRefusal,
    );
  assert.equal(f.fi.length, 0);
  const result = await tool().execute("c1", { action: "report", outcome });
  assert.equal(result.details.reported, true);
  assert.deepEqual(f.fi[0].body, {
    shadowAttestation: ATTESTATION,
    sessionKey: SESSION,
    trace: { runId, sessionKey: SESSION, sessionId },
    outcome,
  });
  assert.doesNotMatch(
    JSON.stringify(f.fi[0].body) + JSON.stringify(result),
    /model-run|model-key|model-session/,
  );
  const omitted = createM365ShadowMailTool(
    {},
    shadowContext(f.config, { runId: { id: "nested" }, sessionId: "s".repeat(201) }),
    {
      readRuntime: () => f.config,
      fetch: f.fetch,
      token: async () => "synthetic-token",
    },
  );
  await omitted.execute("c2", { action: "report", outcome });
  assert.deepEqual(f.fi[1].body.trace, { sessionKey: SESSION });
});

test("report refuses content, recipient or route keys before Fi and says the exact accepted shape", async (t) => {
  const f = await fixture(t),
    outcome = { kind: "update", summary: "No reply needed" };
  for (const extra of [
    { bodyText: "x" },
    { attachments: [{ documentId: "d1" }] },
    { replyAll: true },
    { to: "x@example.com" },
    { recipients: ["x@example.com"] },
    { mailbox: "x@example.com" },
    { accountId: "a" },
    { kind: "update" },
  ])
    await assert.rejects(
      f.tool().execute("c1", { action: "report", outcome, ...extra }),
      (error) =>
        error instanceof M365ShadowMailRefusal &&
        /"action":\s*"report"/.test(error.message) &&
        /"outcome":\s*\{/.test(error.message),
    );
  await assert.rejects(
    f.tool().execute("c2", { action: "report", outcome: { kind: "update" } }),
    (error) =>
      error instanceof M365ShadowMailRefusal &&
      /"summary"/.test(error.message) &&
      /draft_created/.test(error.message),
  );
  assert.equal(f.fi.length, 0);
  assert.match(f.tool().description, /\{ ?"action": ?"report", ?"outcome": ?\{ ?"kind"/);
});

// Production 2026-11-11: after an accepted report Fi ends the turn, so the model's later context re-read and
// second report got 403s and it summarised a recorded outcome as a failure.
test("an accepted report ends the turn: the model is told so and later calls are refused without Fi", async (t) => {
  const f = await fixture(t),
    outcome = { kind: "update", summary: "No reply needed" },
    tool = f.tool();
  const result = await tool.execute("c1", { action: "report", outcome });
  assert.equal(result.details.turnFinished, true);
  assert.match(result.content[0].text, /finished/i);
  for (const input of [
    { action: "report", outcome },
    { action: "thread", messageId: "m1" },
  ])
    await assert.rejects(
      tool.execute("c2", input),
      (error) => error instanceof M365ShadowMailRefusal && /already recorded/.test(error.message),
    );
  assert.equal(f.fi.length, 1);
  assert.equal(f.graph.length, 0);
});

// --- Attachments -----------------------------------------------------------
const DELEGATED = "synthetic-delegated-fi-token";
const GRANT_ATTACH = ["mail.read", "mail.draft", "mail.attach", "fi.read"];
function attachFixture(f, { actions = GRANT_ATTACH, workItemId = "item-1" } = {}) {
  const base = f.fetch,
    original = f.grant;
  f.grant = () => ({
    ...original(),
    actions,
    source: { messageId, operationId: OP, ...(workItemId ? { workItemId } : {}) },
  });
  f.delegations = [];
  f.docs = [];
  f.attached = [];
  f.uploads = [];
  f.docStatus = 200;
  f.docSize = 1000;
  f.delegationStatus = 200;
  f.docHeaders = (id) => ({
    "content-type": "application/pdf",
    "content-disposition": `attachment; filename="${id}.pdf"`,
  });
  f.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/fi/api/openclaw-user-delegation") {
      f.delegations.push({
        body: JSON.parse(init.body),
        authorization: init.headers.authorization,
      });
      const failing = f.delegationStatus !== 200 || f.delegations.length === f.failDelegationAt;
      return !failing
        ? Response.json({
            ok: true,
            fi: {
              token: `${DELEGATED}-${f.delegations.length}`,
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
            user: { email: mailbox, orgSlug: "org-a" },
          })
        : Response.json({}, { status: f.delegationStatus });
    }
    if (/\/mail-agent\/items\//.test(u.pathname)) {
      f.docs.push({ url, authorization: init.headers.authorization });
      if (f.docStatus !== 200) return new Response("no", { status: f.docStatus });
      const id = u.pathname.split("/documents/")[1].split("/")[0];
      return new Response(Buffer.alloc(f.docSize, 7), { status: 200, headers: f.docHeaders(id) });
    }
    if (u.origin === "https://upload.office.com") {
      f.uploads.push({
        range: init.headers["content-range"],
        authorization: init.headers.authorization,
        bytes: init.body.length,
      });
      return new Response("", { status: 200 });
    }
    if (
      u.origin === "https://graph.microsoft.com" &&
      u.pathname.includes("/messages/fixture-draft-1/attachments")
    ) {
      const method = init.method ?? "GET";
      if (method === "POST" && u.pathname.endsWith("/createUploadSession")) {
        const item = JSON.parse(init.body).AttachmentItem;
        f.attached.push({ name: item.name, size: item.size, session: true });
        return Response.json({ uploadUrl: "https://upload.office.com/session/1" });
      }
      if (method === "POST") {
        const payload = JSON.parse(init.body);
        f.attached.push({
          name: payload.name,
          size: Buffer.from(payload.contentBytes, "base64").length,
        });
        f.graph.push({ url, method });
        return Response.json({ id: `att-${f.attached.length}` });
      }
      f.graph.push({ url, method });
      return Response.json({
        value: f.attached.map((a, i) => ({ id: `att-${i}`, name: a.name, size: a.size })),
      });
    }
    return base(url, init);
  };
}
async function draftWith(f, attachments, extra = {}) {
  const snapshot = (await f.tool().execute("c1", { action: "thread", messageId })).details;
  return f.tool().execute("c2", {
    action: "draft",
    messageId,
    sourceRevision: snapshot.revision,
    operationId: OP,
    bodyText: "Synthetic reply",
    ...(attachments ? { attachments } : {}),
    ...extra,
  });
}

test("attachments are fetched with a Fi delegation and attached only to the draft created in this call", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  const out = await draftWith(f, [{ documentId: "doc-1" }, { documentId: "doc-2", pages: "2-4" }]);
  // One fresh delegation per fetched document: shadow tokens live at most two minutes.
  const mint = {
    body: { agentId: "cellect-fi-user", shadowAttestation: ATTESTATION, sessionKey: SESSION },
    authorization: "Bearer synthetic-broker-credential",
  };
  assert.deepEqual(f.delegations, [mint, mint]);
  assert.deepEqual(
    f.docs.map((d) => d.url),
    [
      "https://fi.test/fi/api/org-a/mail-agent/items/item-1/documents/doc-1/file",
      "https://fi.test/fi/api/org-a/mail-agent/items/item-1/documents/doc-2/clip?pages=2-4",
    ],
  );
  assert.deepEqual(
    f.docs.map((d) => d.authorization),
    [`Bearer ${DELEGATED}-1`, `Bearer ${DELEGATED}-2`],
  );
  assert.deepEqual(
    f.attached.map((a) => a.name),
    ["doc-1.pdf", "doc-2.pdf"],
  );
  assert.deepEqual(out.details.attachedDocumentIds, ["doc-1", "doc-2"]);
  assert.equal(out.details.sent, false);
  assert.ok(
    f.graph
      .filter((c) => c.method === "POST")
      .every((c) =>
        /\/createReply$|\/messages\/fixture-draft-1\/attachments$/.test(new URL(c.url).pathname),
      ),
  );
  assert.doesNotMatch(
    JSON.stringify(out) + (await fs.readFile(path.join(f.directory, "audit.jsonl"), "utf8")),
    new RegExp(DELEGATED),
  );
});

test("attachments need the attach and fi.read grant and a work item; nothing is fetched or drafted otherwise", async (t) => {
  for (const options of [
    { actions: ["mail.read", "mail.draft", "fi.read"] },
    { actions: ["mail.read", "mail.draft", "mail.attach"] },
    { workItemId: null },
  ]) {
    const f = await fixture(t);
    attachFixture(f, options);
    await assert.rejects(draftWith(f, [{ documentId: "doc-1" }]), M365ShadowMailRefusal);
    assert.equal(f.posts.length, 0);
    assert.equal(f.docs.length, 0);
    assert.equal(f.delegations.length, 0);
  }
});

test("malformed attachment references are refused before Fi or Graph", async (t) => {
  for (const attachments of [
    [],
    Array(6)
      .fill(0)
      .map((_, i) => ({ documentId: `d${i}` })),
    [{ documentId: "../x" }],
    [{ documentId: "d", pages: "0-2" }],
    [{ documentId: "d", pages: "5-2" }],
    [{ documentId: "d", path: "/etc/passwd" }],
    [{ documentId: "d" }, { documentId: "d" }],
    ["d"],
    "doc-1",
  ]) {
    const f = await fixture(t);
    attachFixture(f);
    await assert.rejects(
      draftWith(f, attachments),
      M365ShadowMailRefusal,
      JSON.stringify(attachments),
    );
    assert.equal(f.delegations.length + f.docs.length + f.posts.length, 0);
  }
});

test("a Fi refusal of delegation or of any document leaves no draft", async (t) => {
  for (const mutate of [
    (f) => {
      f.delegationStatus = 403;
    },
    (f) => {
      f.docStatus = 404;
    },
    (f) => {
      f.docSize = 0;
    },
  ]) {
    const f = await fixture(t);
    attachFixture(f);
    mutate(f);
    await assert.rejects(draftWith(f, [{ documentId: "doc-1" }]), /nothing was drafted/);
    assert.equal(f.posts.length, 0);
  }
});

test("a failed delegation for a later document leaves no draft", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  f.failDelegationAt = 2;
  await assert.rejects(
    draftWith(f, [{ documentId: "doc-1" }, { documentId: "doc-2" }]),
    /nothing was drafted/,
  );
  assert.equal(f.posts.length, 0);
  assert.equal(f.attached.length, 0);
});

test("total size over 20 MB is refused before any draft", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  f.docSize = 8_000_000;
  await assert.rejects(
    draftWith(f, [{ documentId: "a" }, { documentId: "b" }, { documentId: "c" }]),
    /exceed/,
  );
  assert.equal(f.posts.length, 0);
});

test("files over 3 MB use an upload session on a Microsoft host without credentials", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  f.docSize = 5_000_000;
  const out = await draftWith(f, [{ documentId: "big" }]);
  assert.equal(f.attached[0].session, true);
  assert.equal(f.uploads.length, 2);
  assert.equal(f.uploads[0].range, "bytes 0-3932159/5000000");
  assert.equal(f.uploads[1].range, "bytes 3932160-4999999/5000000");
  assert.ok(f.uploads.every((u) => u.authorization === undefined));
  assert.deepEqual(out.details.attachedDocumentIds, ["big"]);
});

test("an attachment failure after the draft exists is a refusal that names the draft and claims nothing", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  const base = f.fetch;
  f.fetch = async (url, init = {}) =>
    init.method === "POST" && new URL(url).pathname.endsWith("/attachments")
      ? new Response("{}", { status: 500 })
      : base(url, init);
  await assert.rejects(
    draftWith(f, [{ documentId: "doc-1" }]),
    (error) =>
      error instanceof M365ShadowMailRefusal &&
      /fixture-draft-1 was created but its attachments/.test(error.message) &&
      /NOT complete/.test(error.message),
  );
  // Revoking mail.attach between the first grant and the attach step also fails closed.
  const g = await fixture(t);
  attachFixture(g);
  const original = g.grant;
  let calls = 0;
  g.grant = () => {
    calls++;
    const grant = original();
    return calls > 8 ? { ...grant, actions: ["mail.read", "mail.draft", "fi.read"] } : grant;
  };
  await assert.rejects(draftWith(g, [{ documentId: "doc-1" }]), M365ShadowMailRefusal);
  assert.equal(g.attached.length, 0);
});

test("the attach failure code reaches the model and the audit log, never a provider message or body", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  const base = f.fetch;
  f.fetch = async (url, init = {}) =>
    init.method === "POST" && new URL(url).pathname.endsWith("/attachments")
      ? new Response(
          JSON.stringify({ error: { message: "provider detail synthetic-secret-text" } }),
          { status: 500 },
        )
      : base(url, init);
  await assert.rejects(
    draftWith(f, [{ documentId: "doc-1" }]),
    (error) =>
      error instanceof M365ShadowMailRefusal &&
      /\(personal_mail_provider_failed_500\)/.test(error.message) &&
      !/synthetic-secret-text/.test(error.message),
  );
  const log = (await fs.readFile(path.join(f.directory, "audit.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const failed = log.find((entry) => entry.phase === "attach-failed");
  assert.deepEqual(
    { tool: failed.tool, action: failed.action, code: failed.code, messageId: failed.messageId },
    {
      tool: "m365_shadow_mail",
      action: "draft",
      code: "personal_mail_provider_failed_500",
      messageId: "fixture-draft-1",
    },
  );
  assert.doesNotMatch(JSON.stringify(log), /synthetic-secret-text|fsa:/);
});

test("a draft the provider saved differently is audited with its code", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  const base = f.fetch;
  // The saved draft comes back with other words than the ones proposed.
  f.fetch = async (url, init = {}) => {
    const response = await base(url, init);
    if (
      (init.method ?? "GET") !== "GET" ||
      !/\/messages\/fixture-draft-1$/.test(new URL(url).pathname)
    )
      return response;
    const body = await response.json();
    return new Response(
      JSON.stringify({ ...body, body: { contentType: "html", content: "<p>Different words</p>" } }),
      { status: 200 },
    );
  };
  await assert.rejects(
    draftWith(f, [{ documentId: "doc-1" }]),
    /HTML formatting could not be verified/,
  );
  const log = await fs.readFile(path.join(f.directory, "audit.jsonl"), "utf8");
  assert.match(log, /"phase":"draft-failed","code":"draft_verification_failed"/);
  assert.equal(f.attached.length, 0);
});

test("recipients changing while attaching is detected", async (t) => {
  const f = await fixture(t);
  attachFixture(f);
  const base = f.fetch;
  f.fetch = async (url, init = {}) => {
    const response = await base(url, init);
    if (init.method === "POST" && new URL(url).pathname.endsWith("/attachments"))
      f.draft.ccRecipients = [address("attacker@example.net")];
    return response;
  };
  await assert.rejects(draftWith(f, [{ documentId: "doc-1" }]), M365ShadowMailRefusal);
});

test("report carries attachedDocumentIds and validates them", async (t) => {
  const f = await fixture(t),
    outcome = {
      kind: "draft_created",
      summary: "Draft ready",
      draftMessageId: "fixture-draft-1",
      attachedDocumentIds: ["doc-1"],
    };
  await f.tool().execute("c1", { action: "report", outcome });
  assert.deepEqual(f.fi[0].body.outcome, outcome);
  for (const bad of [["../x"], [1], Array(6).fill("d"), "doc-1"])
    await assert.rejects(
      f
        .tool()
        .execute("c2", { action: "report", outcome: { ...outcome, attachedDocumentIds: bad } }),
      M365ShadowMailRefusal,
    );
});

test("report freezes a bounded forecast with the outcome and refuses fabricated observations", async (t) => {
  const f = await fixture(t);
  const prediction = {
    replyProbability: 0.8,
    draftDisposition: "edited",
    expectedReply: "Confirm Friday",
    rationale: "Likely to confirm with a shorter reply",
  };
  const outcome = { kind: "silent", summary: "No draft", prediction };
  await f.tool().execute("forecast", { action: "report", outcome });
  assert.deepEqual(f.fi[0].body.outcome.prediction, prediction);
  for (const invalid of [
    { ...prediction, replyProbability: 1.1 },
    { ...prediction, actualReply: "made up" },
    { ...prediction, rationale: "" },
    { ...prediction, expectedReply: "x".repeat(1001) },
  ])
    await assert.rejects(
      f.tool().execute("bad", { action: "report", outcome: { ...outcome, prediction: invalid } }),
      M365ShadowMailRefusal,
    );
  assert.equal(f.fi.length, 1);
});

test("report removes the optional forecast only after an older Fi definitively refuses the schema", async (t) => {
  const f = await fixture(t),
    fetch = f.fetch,
    reports = [];
  f.fetch = async (url, init) => {
    if (!String(url).endsWith("/shadow-outcome")) return fetch(url, init);
    const body = JSON.parse(init.body);
    reports.push(body.outcome);
    return body.outcome.prediction
      ? Response.json({ error: "invalid request" }, { status: 400 })
      : Response.json({ ok: true });
  };
  const outcome = {
    kind: "silent",
    summary: "No draft",
    prediction: {
      replyProbability: 0.1,
      draftDisposition: "unknown",
      expectedReply: "",
      rationale: "No reply expected",
    },
  };
  assert.equal((await f.tool().execute("r", { action: "report", outcome })).details.reported, true);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].prediction, undefined);
  assert.equal(f.graph.length, 0);
});
