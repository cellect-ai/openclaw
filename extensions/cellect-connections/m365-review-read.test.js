import assert from "node:assert/strict";
import test from "node:test";
import plugin from "./index.js";
import { createM365ReviewReadTool, reviewReadAdmitted } from "./m365-review-read.js";

const receipt = `pra:fixture-job:${"A".repeat(43)}`;
const sessionKey = `agent:cellect-fi-user:hook:fi-review:${"a".repeat(40)}`;
const email = "owner@example.test";
const range = { startTime: "2026-11-01T00:00:00Z", endTime: "2026-11-08T00:00:00Z" };
const list = { action: "mail_list", sourceId: "mail", ...range, maxResults: 2 };
const calendar = { action: "calendar_events", sourceId: "calendar", ...range, maxResults: 2 };
const unpack = (result) => JSON.parse(result.content[0].text);

function fixture() {
  const f = { fi: [], graph: [], audits: [], allowed: true, active: true, tokenCalls: 0 };
  f.profile = {
    enabled: true,
    revision: "11111111-1111-4111-8111-111111111111",
    mainConversationId: "22222222-2222-4222-8222-222222222222",
    sources: [
      { id: "mail", kind: "mail", enabled: true, locator: { provider: "m365", mailbox: email } },
      {
        id: "calendar",
        kind: "calendar",
        enabled: true,
        locator: { provider: "m365", mailbox: email },
      },
    ],
  };
  f.config = {
    plugins: {
      entries: {
        "fi-user": {
          config: {
            baseUrl: "https://fi.test/fi",
            tenantOrgId: "org-a",
            brokerTokenEnv: "synthetic-review-broker",
          },
        },
        "cellect-requester-google": {
          config: {
            agents: ["cellect-fi-user"],
            requesters: {},
            personalMail: { enabled: true, environment: "prod", orgId: "org-a" },
            m365Mail: {
              agents: ["cellect-fi-user"],
              auditLog: "/synthetic/review-audit.jsonl",
              connections: {
                [email]: {
                  clientId: "fixture-client",
                  tenantId: "fixture-tenant",
                  tokenCachePath: "/synthetic/cache",
                },
              },
            },
          },
        },
      },
    },
  };
  f.context = {
    agentId: "cellect-fi-user",
    sessionKey,
    runId: "fixture-run",
    hookRequesterAttestation: receipt,
    assertInvocationCurrent() {
      assert.ok(f.active, "retired invocation");
    },
  };
  f.grant = () => ({
    ok: true,
    user: { email, orgId: "org-a", orgSlug: "org-a", role: "owner" },
    requester: { channel: "personal-agent-review", email },
    fi: { token: "synthetic-private-token", expiresAt: Date.now() / 1000 + 60 },
    review: {
      profile: structuredClone(f.profile),
      roomId: "!main:matrix.test",
      jobId: "fixture-job",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });
  f.graphResponse = (url) =>
    url.pathname === "/v1.0/me"
      ? { id: "provider-owner", mail: email }
      : url.pathname.includes("/messages/")
        ? {
            id: "message-001",
            subject: "Fixture request",
            body: { contentType: "text", content: "Synthetic source body" },
          }
        : { value: [] };
  f.fetch = async (raw, init = {}) => {
    const url = new URL(raw);
    if (url.origin === "https://fi.test") {
      f.fi.push({ path: url.pathname, input: JSON.parse(init.body), method: init.method });
      assert.equal(url.pathname, "/fi/api/personal-agent/background-grant");
      assert.deepEqual(JSON.parse(init.body), {
        reviewAttestation: receipt,
        sessionKey: f.context.sessionKey,
      });
      assert.equal(init.headers.authorization, "Bearer synthetic-review-broker");
      const response = f.allowed
        ? Response.json(f.grant())
        : Response.json({ error: "forbidden" }, { status: 403 });
      await f.afterFi?.();
      return response;
    }
    assert.equal(url.origin, "https://graph.microsoft.com");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer synthetic-provider-token");
    f.graph.push({ url, method: init.method, grantsBefore: f.fi.length });
    const value = await f.graphResponse(url);
    await f.afterGraph?.(url);
    return value instanceof Response ? value : Response.json(value);
  };
  f.sleeps = [];
  f.tool = (context = f.context) =>
    createM365ReviewReadTool({}, context, {
      readRuntime: () => f.config,
      fetch: f.fetch,
      sleep: async (ms, abort) => {
        f.sleeps.push(ms);
        f.sleepSignal = abort;
      },
      cursorKey: Buffer.alloc(32, 7),
      token: async () => {
        f.tokenCalls++;
        await f.afterToken?.();
        return "synthetic-provider-token";
      },
      audit: async (file, entry) => {
        await f.beforeAudit?.();
        f.audits.push({ file, entry });
      },
    });
  return f;
}

test("only an exact owner review hook gets the review reader; shadow and interactive admission remain separate", () => {
  const f = fixture();
  let factory;
  plugin.register({
    registerTool(value) {
      factory = value;
    },
  });
  assert.deepEqual(
    factory({ ...f.context, config: f.config }).map((t) => t.name),
    ["m365_review_read"],
  );
  assert.deepEqual(
    factory({
      ...f.context,
      sessionKey: sessionKey.replace("agent:cellect-fi-user:", ""),
      config: f.config,
    }).map((t) => t.name),
    ["m365_review_read"],
  );
  for (const patch of [
    { runId: undefined },
    { agentId: "cellect-fi-admin" },
    { requesterSenderId: "@owner:matrix.test" },
    { hookRequesterAttestation: undefined },
    { hookRequesterAttestation: `fsa:fixture-job:${"A".repeat(43)}` },
    { sessionKey: sessionKey + ":suffix" },
    { sessionKey: "agent:cellect-fi-user:cron:job" },
  ]) {
    assert.equal(
      factory({ ...f.context, ...patch, config: f.config }),
      null,
      JSON.stringify(patch),
    );
  }
  assert.equal(reviewReadAdmitted(f.context, { m365Mail: { agents: [], auditLog: "/a" } }), false);
});

test("admin review mail uses the enrolled owner and requires the matching broker tier", async () => {
  const f = fixture();
  const config = f.config.plugins.entries["cellect-requester-google"].config;
  config.m365Mail.agents.push("cellect-fi-admin");
  f.context.agentId = "cellect-fi-admin";
  assert.equal(reviewReadAdmitted(f.context, config), false);
  f.context.sessionKey = sessionKey.replace("cellect-fi-user", "cellect-fi-admin");
  assert.equal(reviewReadAdmitted(f.context, config), true);
  await assert.rejects(f.tool().execute("test", list), /invalid_source_grant/);
  assert.equal(f.graph.length, 0);
  const grant = f.grant;
  f.grant = () => {
    const result = grant();
    return { ...result, review: { ...result.review, agentId: "cellect-fi-admin" } };
  };
  const result = unpack(await f.tool().execute("test", list));
  assert.equal(result.complete, true);
  assert.deepEqual(
    f.graph.map(({ url }) => url.pathname),
    ["/v1.0/me", "/v1.0/me/messages"],
  );
});

test("the tool rejects writes, identity/route overrides and invalid dates before provider access", async () => {
  const f = fixture(),
    tool = f.tool();
  for (const input of [
    { ...list, action: "send" },
    { ...list, mailbox: "other@example.test" },
    { ...list, route: "/users/other/messages" },
    { ...list, reviewAttestation: receipt },
    { ...list, startTime: "2026-02-30T00:00:00Z" },
    { ...list, maxResults: 51 },
    { ...list, sourceId: "../other" },
  ])
    await assert.rejects(tool.execute("test", input), /personal_review_/);
  assert.equal(f.graph.length, 0);
  assert.equal(f.fi.length, 0);
});

test("mail listing uses only own /me and revalidates before and after each provider request", async () => {
  const f = fixture();
  f.graphResponse = (url) =>
    url.pathname === "/v1.0/me"
      ? { id: "owner", userPrincipalName: email }
      : {
          value: [
            {
              id: "message-001",
              subject: "Fixture",
              body: "must not appear in listing",
              secret: "unselected",
            },
          ],
        };
  const result = unpack(await f.tool().execute("test", list));
  assert.equal(result.complete, true);
  assert.equal(result.nextCursor, null);
  assert.equal(result.messages[0].subject, "Fixture");
  assert.equal(result.messages[0].body, undefined);
  assert.equal(result.messages[0].secret, undefined);
  assert.equal(result.untrustedContent, true);
  assert.equal(f.graph.length, 2);
  assert.ok(f.graph[1].grantsBefore > f.graph[0].grantsBefore);
  assert.ok(f.fi.length >= 6);
  assert.equal(f.audits.length, 1);
  assert.ok(!JSON.stringify(result).includes("synthetic-provider-token"));
  assert.ok(!JSON.stringify(f.audits).includes(receipt));
});

test("source authorization cannot be replaced by another mailbox, source kind, provider or tenant", async () => {
  for (const change of [
    (f) => {
      f.profile.sources[0].enabled = false;
    },
    (f) => {
      f.profile.enabled = false;
    },
    (f) => {
      f.profile.sources[0].locator.mailbox = "other@example.test";
    },
    (f) => {
      f.profile.sources[0].kind = "calendar";
    },
    (f) => {
      f.profile.sources[0].locator.provider = "gmail";
    },
    (f) => {
      f.profile.sources.push({ ...f.profile.sources[0] });
    },
    (f) => {
      const grant = f.grant;
      f.grant = () => ({
        ...grant(),
        requester: { channel: "personal-agent-review", email: "other@example.test" },
      });
    },
    (f) => {
      const grant = f.grant;
      f.grant = () => ({ ...grant(), user: { ...grant().user, orgId: "org-b" } });
    },
    (f) => {
      const grant = f.grant;
      f.grant = () => ({
        ...grant(),
        review: { ...grant().review, expiresAt: new Date(Date.now() - 1).toISOString() },
      });
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.tool().execute("test", list), /personal_review_/);
    assert.equal(f.graph.length, 0);
  }
});

test("a provider owner mismatch refuses before reading mailbox data", async () => {
  const f = fixture();
  f.graphResponse = () => ({ id: "wrong-owner", mail: "other@example.test" });
  await assert.rejects(f.tool().execute("test", list), /provider_owner_mismatch/);
  assert.equal(f.graph.length, 1);
});

test("revocation, profile change, connection replacement and retired invocation stop subsequent dispatch", async () => {
  for (const change of [
    (f) => {
      f.allowed = false;
    },
    (f) => {
      f.profile.revision = "33333333-3333-4333-8333-333333333333";
    },
    (f) => {
      f.config.plugins.entries["cellect-requester-google"].config.m365Mail.connections[
        email
      ].tokenCachePath = "/synthetic/replaced";
    },
    (f) => {
      f.active = false;
    },
  ]) {
    const f = fixture();
    f.afterToken = () => change(f);
    await assert.rejects(f.tool().execute("test", list));
    assert.equal(f.graph.length, 0);
  }
});

test("revocation after a provider read withholds its body and does not log contents", async () => {
  const f = fixture();
  f.afterGraph = (url) => {
    if (url.pathname !== "/v1.0/me") f.allowed = false;
  };
  await assert.rejects(
    f.tool().execute("test", { action: "mail_read", sourceId: "mail", messageId: "message-001" }),
    /grant_refused_403/,
  );
  assert.equal(f.audits.length, 0);
});

// The digest's last base64url character carries padding bits, so changing it can
// leave the decoded digest unchanged. Change the first digest character instead.
function tamperDigest(cursor) {
  const dot = cursor.indexOf(".");
  return cursor.slice(0, dot + 1) + (cursor[dot + 1] === "A" ? "B" : "A") + cursor.slice(dot + 2);
}
test("calendar occurrences paginate with source/query-bound cursors and honest completeness", async () => {
  const f = fixture();
  f.graphResponse = (url) =>
    url.pathname === "/v1.0/me"
      ? { id: "owner", mail: email }
      : url.searchParams.has("$skiptoken")
        ? { value: [{ id: "event-002", subject: "Second" }] }
        : {
            value: [
              {
                id: "event-001",
                subject: "First",
                showAs: "busy",
                responseStatus: { response: "accepted" },
              },
            ],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=provider-page-2",
          };
  const first = unpack(await f.tool().execute("test", calendar));
  assert.equal(first.complete, false);
  assert.equal(first.truncated, true);
  assert.ok(first.nextCursor);
  const second = unpack(await f.tool().execute("test", { ...calendar, cursor: first.nextCursor }));
  assert.equal(second.complete, true);
  assert.equal(second.events[0].id, "event-002");
  assert.equal(second.nextCursor, null);
  await assert.rejects(
    f
      .tool()
      .execute("test", { ...calendar, endTime: "2026-11-09T00:00:00Z", cursor: first.nextCursor }),
    /invalid_cursor/,
  );
  await assert.rejects(
    f.tool().execute("test", { ...calendar, cursor: tamperDigest(first.nextCursor) }),
    /invalid_cursor/,
  );
  f.profile.sources.push({ ...f.profile.sources[1], id: "other-calendar" });
  await assert.rejects(
    f.tool().execute("test", { ...calendar, sourceId: "other-calendar", cursor: first.nextCursor }),
    /invalid_cursor/,
  );
});

test("calendar and mail pagination never follow another host, version, mailbox or resource", async () => {
  for (const next of [
    "https://evil.test/v1.0/me/calendarView?$skiptoken=x",
    "https://graph.microsoft.com/beta/me/calendarView?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/users/other/calendarView?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=x",
    "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=x#fragment",
    "https://user@graph.microsoft.com/v1.0/me/calendarView?$skiptoken=x",
  ]) {
    const f = fixture();
    f.graphResponse = (url) =>
      url.pathname === "/v1.0/me"
        ? { id: "owner", mail: email }
        : { value: [], "@odata.nextLink": next };
    await assert.rejects(f.tool().execute("test", calendar), /invalid_provider_continuation/);
    assert.equal(f.graph.length, 2);
  }
});

test("folder-scoped sources retain the same folder through OData continuation syntax", async () => {
  const f = fixture();
  f.profile.sources[0].locator.folder = "inbox";
  f.graphResponse = (url) =>
    url.pathname === "/v1.0/me"
      ? { id: "owner", mail: email }
      : url.searchParams.has("$skiptoken")
        ? { value: [] }
        : {
            value: [],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/mailFolders('inbox')/messages?$skiptoken=next",
          };
  const first = unpack(await f.tool().execute("test", list));
  assert.equal(first.complete, false);
  await f.tool().execute("test", { ...list, cursor: first.nextCursor });
  assert.ok(
    f.graph
      .filter((r) => r.url.pathname !== "/v1.0/me")
      .every((r) => r.url.pathname === "/v1.0/me/mailFolders/inbox/messages"),
  );
  await assert.rejects(
    f.tool().execute("test", { ...list, folder: "sentitems" }),
    /source_folder_mismatch/,
  );
});

test("message bodies are converted, bounded and explicitly marked untrusted", async () => {
  const f = fixture();
  f.graphResponse = (url) =>
    url.pathname === "/v1.0/me"
      ? { id: "owner", mail: email }
      : {
          id: "message-001",
          body: { contentType: "html", content: "<p>" + "x".repeat(50_000) + "</p>" },
        };
  const result = unpack(
    await f
      .tool()
      .execute("test", { action: "mail_read", sourceId: "mail", messageId: "message-001" }),
  );
  assert.equal(result.message.bodyText.length, 40_000);
  assert.equal(result.message.bodyTruncated, true);
  assert.equal(result.untrustedContent, true);
});

test("provider failures and oversized responses surface fixed codes rather than provider body text", async () => {
  const f = fixture();
  f.graphResponse = () => new Response("private provider failure", { status: 403 });
  await assert.rejects(
    f.tool().execute("test", list),
    (error) => error.message === "personal_review_provider_status_403",
  );
  f.graphResponse = () => new Response("x", { headers: { "content-length": "2000001" } });
  await assert.rejects(f.tool().execute("test", list), /provider_response_too_large/);
});

test("unexpected cache and transport errors cannot repeat private fragments to the model", async () => {
  const f = fixture();
  f.afterToken = () => {
    throw new Error("private-cache-fragment");
  };
  await assert.rejects(
    f.tool().execute("test", list),
    (error) => error.message === "personal_review_own_connection_auth_unavailable",
  );
  assert.equal(f.graph.length, 0);
  const g = fixture();
  g.graphResponse = () => {
    throw new Error("private-provider-fragment");
  };
  await assert.rejects(
    g.tool().execute("test", list),
    (error) => error.message === "personal_review_provider_transport_unavailable",
  );
  const h = fixture();
  h.afterFi = () => {
    throw new Error("private-fi-fragment");
  };
  await assert.rejects(
    h.tool().execute("test", list),
    (error) => error.message === "personal_review_grant_transport_unavailable",
  );
  const i = fixture();
  i.beforeAudit = () => {
    throw new Error("private-audit-fragment");
  };
  await assert.rejects(
    i.tool().execute("test", list),
    (error) => error.message === "personal_review_audit_unavailable",
  );
});

const read = { action: "mail_read", sourceId: "mail", messageId: "message-001" };
function limitedFetch(f, responses) {
  const grantFetch = f.fetch;
  f.fetch = async (raw, init) =>
    new URL(raw).origin === "https://fi.test" && responses.length
      ? responses.shift()
      : grantFetch(raw, init);
}
const limited = (retryAfter) =>
  new Response("{}", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });

test("a rate-limited grant waits for retry-after, passes the abort signal, and retries", async () => {
  const f = fixture();
  limitedFetch(f, [limited("2"), limited("3")]);
  assert.ok(await f.tool().execute("test", read));
  assert.deepEqual(f.sleeps, [2000, 3000]);
  assert.ok(f.sleepSignal === undefined || f.sleepSignal instanceof AbortSignal);
});

test("a retry-after beyond the cap or the remaining budget returns the 429 at once", async () => {
  for (const [first, second] of [["6"], ["4", "2"]]) {
    const f = fixture();
    let calls = 0;
    f.fetch = async (raw) => {
      if (new URL(raw).origin === "https://fi.test") {
        calls++;
        return limited(calls === 1 ? first : second);
      }
      throw new Error("unexpected");
    };
    await assert.rejects(f.tool().execute("test", read), /grant_refused_429/);
    assert.deepEqual(f.sleeps, first === "6" ? [] : [4000]);
    assert.equal(calls, first === "6" ? 1 : 2);
  }
});

test("retry-after that is not a positive integer waits one second", async () => {
  for (const value of ["0", "-1", "1.5", "Wed, 21 Oct 2026 07:28:00 GMT", undefined]) {
    const f = fixture();
    limitedFetch(f, [limited(value)]);
    await f.tool().execute("test", read);
    assert.deepEqual(f.sleeps, [1000], String(value));
  }
});

test("a grant still rate-limited after two retries refuses with the same code and cancels discarded bodies", async () => {
  const f = fixture();
  let calls = 0,
    cancelled = 0;
  f.fetch = async (raw) => {
    if (new URL(raw).origin === "https://fi.test") {
      calls++;
      return {
        status: 429,
        headers: new Headers({ "retry-after": "1" }),
        body: {
          cancel: async () => {
            cancelled++;
          },
        },
      };
    }
    throw new Error("unexpected");
  };
  await assert.rejects(f.tool().execute("test", read), /grant_refused_429/);
  assert.equal(calls, 3);
  assert.equal(cancelled, 2);
  assert.deepEqual(f.sleeps, [1000, 1000]);
});

test("a retired invocation stops the grant retry before another request", async () => {
  const f = fixture();
  let calls = 0;
  f.fetch = async (raw) => {
    if (new URL(raw).origin === "https://fi.test") {
      calls++;
      return limited("1");
    }
    throw new Error("unexpected");
  };
  f.tool = (context = f.context) =>
    createM365ReviewReadTool({}, context, {
      readRuntime: () => f.config,
      fetch: f.fetch,
      sleep: async () => {
        f.active = false;
      },
    });
  await assert.rejects(f.tool().execute("test", read));
  assert.equal(calls, 1);
});
