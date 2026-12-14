import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sealCache } from "./cellect-mail.js";
import plugin from "./index.js";

const OWNER = "requester@example.com",
  SHARED = "operations@partner.example",
  OTHER = "other@example.com";
const SENDER = "UREQUESTER123",
  TOKEN = "synthetic-requester-token";
const ROOT = `/users/${encodeURIComponent(SHARED)}`;
const FI = "https://fi.example/fi",
  ORG = "tenant-fixture";

function identity(agentId, claimsPatch = {}, patch = {}) {
  const iat = Math.floor(Date.now() / 1000),
    exp = iat + 300;
  const claims = {
    iss: "fi-openclaw-user-delegation",
    aud: "fi-openclaw-user-api",
    sub: OWNER,
    agent_id: agentId,
    slack_user_id: SENDER,
    org_slug: "fixture",
    iat,
    exp,
    ...claimsPatch,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    ok: true,
    user: { email: OWNER, orgId: ORG, orgSlug: "fixture", role: "member" },
    requester: { channel: "slack" },
    fi: { token: `${encode({ alg: "HS256" })}.${encode(claims)}.synthetic`, expiresAt: claims.exp },
    ...patch,
  };
}

async function registered(t, agentId = "cellect-fi-admin") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-shared-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tokenCachePath = path.join(dir, "requester.json");
  await fs.writeFile(
    tokenCachePath,
    sealCache(
      {
        AccessToken: {
          own: {
            client_id: "client",
            target: "Mail.ReadWrite Mail.ReadWrite.Shared Mail.Send.Shared",
            secret: TOKEN,
            expires_on: "4102444800",
          },
        },
        RefreshToken: { own: { client_id: "client", secret: "synthetic-refresh" } },
      },
      null,
      Date.now(),
    ),
  );
  const connection = { clientId: "client", tenantId: "tenant", tokenCachePath };
  const mail = {
    agents: [agentId],
    requesters: { [SENDER]: OWNER },
    auditLog: path.join(dir, "audit.jsonl"),
    connections: {
      [OWNER]: connection,
      [OTHER]: { ...connection, tokenCachePath: "/must-not-borrow/other.json" },
    },
    superadminOwners: [OWNER],
    crossMailboxDomains: ["example.com"],
    superadminConnections: {
      [OWNER]: { ...connection, tokenCachePath: "/must-not-borrow/superadmin.json" },
    },
  };
  const config = { agents: [], requesters: {}, m365Mail: mail };
  const fi =
    agentId === "cellect-main"
      ? { operatorAgentId: "cellect-main" }
      : { tenantOrgId: ORG, baseUrl: FI, brokerTokenEnv: "synthetic-fi-broker" };
  const runtime = {
    plugins: { entries: { "fi-user": { config: fi }, "cellect-requester-google": { config } } },
  };
  const calls = [],
    proofs = [];
  let fetchResponse = async (url) =>
    url.includes("/me?") ? Response.json({ mail: OWNER }) : Response.json({ value: [] });
  let authorize = async () => Response.json(identity(agentId));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (url === `${FI}/api/openclaw-user-delegation`) {
      assert.equal(init.headers.authorization, "Bearer synthetic-fi-broker");
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { agentId, requesterSenderId: SENDER });
      proofs.push(body);
      return authorize();
    }
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    return fetchResponse(url, init);
  });
  let factory;
  plugin.register({
    config: runtime,
    registerTool(value) {
      factory = value;
    },
  });
  let active = true;
  const context = {
    config: runtime,
    agentId,
    messageChannel: "slack",
    requesterSenderId: SENDER,
    agentAccountId: "mail-account",
    nativeChannelId: "CMAILBOX123",
    currentMessageId: "1793726814.816939",
    runId: "native-mail-run",
    sessionKey: `agent:${agentId}:slack:channel:cmailbox123:thread:1793726814.816939`,
    assertInvocationCurrent() {
      if (!active) throw new Error("Native turn retired");
    },
  };
  const tool = factory(context).find((value) => value.name === "m365_mail");
  assert.ok(tool, "actual plugin factory registers the requester mail tool");
  return {
    tool,
    calls,
    proofs,
    fi,
    mail,
    context,
    dir,
    retire: () => {
      active = false;
    },
    authorize: (value) => {
      authorize = value;
    },
    respond: (value) => {
      fetchResponse = value;
    },
  };
}

for (const agentId of ["cellect-fi-user", "cellect-fi-admin", "cellect-main"]) {
  test(`${agentId} reads a provider-permitted shared mailbox only with the requester's own connection`, async (t) => {
    const h = await registered(t, agentId);
    h.respond(async (url) =>
      url.includes("/me?")
        ? Response.json({ mail: OWNER })
        : Response.json({ value: [{ id: "shared-message-id", subject: "RFI fixture" }] }),
    );
    const result = await h.tool.execute("shared-read", {
      action: "search",
      targetMailbox: SHARED,
      query: "RFI",
    });
    assert.equal(result.details.mailbox, SHARED);
    assert.equal(result.details.count, 1);
    assert.deepEqual(
      h.calls.map((value) => new URL(value.url).pathname),
      ["/v1.0/me", `/v1.0${ROOT}/messages`],
    );
    assert.ok(h.calls.every((value) => value.method === "GET"));
    if (agentId !== "cellect-main")
      assert.ok(h.proofs.length >= 3, "the canonical Fi owner rechecks every provider read");
    else assert.equal(h.proofs.length, 0, "Operator never mints a tenant user delegation");
    const audit = (await fs.readFile(h.mail.auditLog, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(audit.every((value) => value.requester === OWNER && value.mailbox === SHARED));
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });
}

test("an own-mailbox search retains /me routing", async (t) => {
  const h = await registered(t);
  await h.tool.execute("own-read", { action: "search", query: "RFI" });
  assert.ok(h.calls.every((value) => new URL(value.url).pathname.startsWith("/v1.0/me")));
});

test("Microsoft 403 on a shared mailbox is final and never falls back to another account", async (t) => {
  const h = await registered(t);
  h.respond(async (url) =>
    url.includes("/me?")
      ? Response.json({ mail: OWNER })
      : new Response("Forbidden", { status: 403 }),
  );
  await assert.rejects(
    h.tool.execute("denied", { action: "search", targetMailbox: SHARED, query: "RFI" }),
    /403/,
  );
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls[1].url.includes(`${ROOT}/messages?`));
});

test("an unverified Slack account refuses before touching a provider connection", async (t) => {
  const h = await registered(t);
  h.authorize(async () => new Response("Not found", { status: 404 }));
  await assert.rejects(
    h.tool.execute("unlinked", { action: "search", targetMailbox: SHARED, query: "RFI" }),
    /current membership.*404/,
  );
  assert.equal(h.calls.length, 0);
});

test("the canonical Fi identity fixes an unmapped tenant Slack requester without borrowing a target's account", async (t) => {
  const h = await registered(t);
  h.mail.requesters = {};
  const result = await h.tool.execute("no-local-map", { action: "account" });
  assert.equal(result.details.mailbox, OWNER);
  assert.ok(h.proofs.length >= 2);
  assert.ok(h.calls.every((value) => value.url.includes("/me?")));
  assert.ok(!JSON.stringify(result).includes(identity("cellect-fi-admin").fi.token));
});

for (const mismatch of [
  "org",
  "agent",
  "sender",
  "subject",
  "expiry",
  "retired",
  "tenant changed",
]) {
  test(`a canonical Slack proof with ${mismatch} mismatch never reaches Microsoft`, async (t) => {
    const h = await registered(t);
    h.authorize(async () => {
      const claims =
        mismatch === "agent"
          ? { agent_id: "cellect-fi-user" }
          : mismatch === "sender"
            ? { slack_user_id: "UOTHERUSER123" }
            : mismatch === "subject"
              ? { sub: OTHER }
              : mismatch === "expiry"
                ? { exp: Math.floor(Date.now() / 1000) - 1 }
                : {};
      const patch =
        mismatch === "org" ? { user: { email: OWNER, orgId: "other", orgSlug: "fixture" } } : {};
      if (mismatch === "retired") h.retire();
      if (mismatch === "tenant changed") h.fi.tenantOrgId = "other";
      return Response.json(identity("cellect-fi-admin", claims, patch));
    });
    await assert.rejects(
      h.tool.execute("mismatched", { action: "search", targetMailbox: SHARED, query: "RFI" }),
    );
    assert.equal(h.calls.length, 0);
  });
}

test("a refused canonical owner does not fall back to a configured Slack map", async (t) => {
  const h = await registered(t);
  h.authorize(async () => new Response("Forbidden", { status: 403 }));
  await assert.rejects(h.tool.execute("refused-owner", { action: "search", query: "RFI" }), /403/);
  assert.equal(h.proofs.length, 1);
  assert.equal(h.calls.length, 0);
});

for (const key of [
  "runId",
  "sessionKey",
  "agentAccountId",
  "currentMessageId",
  "assertInvocationCurrent",
]) {
  test(`tenant Slack requester proof requires native ${key}`, async (t) => {
    const h = await registered(t);
    delete h.context[key];
    await assert.rejects(
      h.tool.execute("unbound", { action: "search", query: "RFI" }),
      /current native requester/,
    );
    assert.equal(h.proofs.length, 0);
    assert.equal(h.calls.length, 0);
  });
}

test("malformed canonical identity responses remain private and never reach Microsoft", async (t) => {
  const h = await registered(t);
  h.authorize(async () => new Response("synthetic-private-body"));
  await assert.rejects(
    h.tool.execute("malformed", { action: "search", query: "RFI" }),
    (error) =>
      /invalid Slack requester proof/.test(error.message) &&
      !error.message.includes("synthetic-private-body"),
  );
  assert.equal(h.calls.length, 0);
});

test("a missing own connection cannot borrow the target or legacy Superadmin cache", async (t) => {
  const h = await registered(t, "cellect-main");
  delete h.mail.connections[OWNER];
  await assert.rejects(
    h.tool.execute("disconnected", { action: "search", targetMailbox: OTHER, query: "RFI" }),
    /not connected/,
  );
  assert.equal(h.calls.length, 0);
});

test("a cache for an unrelated Microsoft account refuses before shared message retrieval", async (t) => {
  const h = await registered(t);
  h.respond(async () => Response.json({ mail: OTHER, userPrincipalName: OTHER }));
  await assert.rejects(
    h.tool.execute("wrong-account", { action: "search", targetMailbox: SHARED, query: "RFI" }),
    /different account/,
  );
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].url.includes("/me?"));
});

test("shared drafts use the selected mailbox, retain HTML and reconcile their receipt without sending", async (t) => {
  const h = await registered(t);
  const state = { id: "shared-draft-id", changeKey: "revision-one", isDraft: true };
  h.respond(async (url, init) => {
    if (url.includes("/me?")) return Response.json({ mail: OWNER });
    assert.ok(new URL(url).pathname.startsWith(`/v1.0${ROOT}/messages`));
    if (init.method === "POST") Object.assign(state, JSON.parse(init.body));
    return Response.json(state);
  });
  const input = {
    action: "draft",
    targetMailbox: SHARED,
    operationId: "shared_draft_operation_01",
    subject: "RFI fixture",
    to: ["recipient@example.com"],
    bodyText: "First.\n\nSecond.",
  };
  const first = await h.tool.execute("draft", input);
  const retry = await h.tool.execute("retry", input);
  assert.equal(first.details.from, SHARED);
  assert.equal(first.details.sent, false);
  assert.match(first.details.draftRevision, /^draft-v1-/);
  assert.equal(retry.details.replayed, true);
  assert.equal(h.calls.filter((value) => value.method === "POST").length, 1);
  assert.equal(state.body.content, "<p>First.</p>\n<p>Second.</p>");
  assert.ok(h.calls.every((value) => !value.url.endsWith("/send")));
});

test("shared write permission denial preserves the existing unknown-outcome retry fence", async (t) => {
  const h = await registered(t);
  h.respond(async (url) =>
    url.includes("/me?")
      ? Response.json({ mail: OWNER })
      : new Response("Forbidden", { status: 403 }),
  );
  const input = {
    action: "mark_read",
    targetMailbox: SHARED,
    operationId: "shared_mark_operation_01",
    messageId: "shared-message-id",
    isRead: true,
  };
  await assert.rejects(h.tool.execute("write-denied", input), /403/);
  await assert.rejects(h.tool.execute("retry", input), /may already have been applied/);
  assert.equal(h.calls.filter((value) => value.method === "PATCH").length, 1);
});

function txnIdentity(agentId, claimsPatch = {}, patch = {}) {
  const iat = Math.floor(Date.now() / 1000),
    exp = iat + 600;
  const claims = {
    iss: FI,
    aud: "fi-openclaw-user-api",
    sub: OWNER,
    email: OWNER,
    org: ORG,
    env: "prod",
    scope: `agent:${agentId} workspace:read`,
    act: { sub: agentId, act: { client_id: "gateway-credential:test-cred" } },
    tctx: { slack_user_id: SENDER },
    iat,
    exp,
    jti: "txn-jti-1",
    ...claimsPatch,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    ok: true,
    user: { email: OWNER, orgId: ORG, orgSlug: "fixture", role: "owner" },
    requester: { channel: "slack", email: OWNER },
    fi: {
      token: `${encode({ alg: "ES256", kid: "k1", typ: "txntoken+jwt" })}.${encode(claims)}.synthetic`,
      expiresAt: claims.exp,
    },
    ...patch,
  };
}

for (const agentId of ["cellect-fi-user", "cellect-fi-admin"]) {
  test(`${agentId} accepts an issued ES256 txntoken+jwt Slack delegation proof`, async (t) => {
    const h = await registered(t, agentId);
    h.authorize(async () => Response.json(txnIdentity(agentId)));
    const result = await h.tool.execute("txn-account", { action: "account" });
    assert.equal(result.details.mailbox, OWNER);
    assert.ok(h.proofs.length >= 2);
  });
}

for (const mismatch of ["org", "agent", "sender", "subject", "issuer", "scope", "expiry"]) {
  test(`an issued txntoken+jwt Slack proof with ${mismatch} mismatch never reaches Microsoft`, async (t) => {
    const h = await registered(t);
    h.authorize(async () => {
      const claims =
        mismatch === "org"
          ? { org: "other-org" }
          : mismatch === "agent"
            ? { act: { sub: "cellect-fi-user" }, scope: "agent:cellect-fi-user workspace:read" }
            : mismatch === "sender"
              ? { tctx: { slack_user_id: "UOTHERUSER123" } }
              : mismatch === "subject"
                ? { sub: OTHER }
                : mismatch === "issuer"
                  ? { iss: "https://other.example/fi" }
                  : mismatch === "scope"
                    ? { scope: "workspace:read" }
                    : { exp: Math.floor(Date.now() / 1000) - 1 };
      return Response.json(txnIdentity("cellect-fi-admin", claims));
    });
    await assert.rejects(
      h.tool.execute("txn-mismatch", { action: "account" }),
      /could not verify this Slack account owner/,
    );
    assert.equal(h.calls.length, 0);
  });
}
