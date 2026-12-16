import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createPersonalMailHttpHandler } from "./personal-mail-http.js";
const token = "synthetic-hook-credential-32-characters";
const attestation = `fsa:job-1:${"A".repeat(43)}`;
const body = { shadowAttestation: attestation, action: "probe", input: {} };
function fixture() {
  const f = {
    sessions: 0,
    calls: [],
    current: 0,
    actions: ["mail.discover", "mail.read", "mail.recover", "mail.trace"],
  };
  f.config = {
    hooks: { token, enabled: true },
    plugins: {
      entries: {
        "cellect-requester-google": {
          llm: {
            allowAgentIdOverride: true,
            allowModelOverride: true,
            allowedModels: ["p/m"],
            allowedCompletionModels: ["p/m"],
          },
          config: {
            personalMail: {
              enabled: true,
              orgId: "a",
              environment: "prod",
              agentId: "mail-fixture",
              model: "p/m",
            },
          },
        },
        "fi-user": {
          config: { baseUrl: "https://fi.test/fi", brokerTokenEnv: "synthetic-broker-credential" },
        },
      },
    },
  };
  f.source = {
    revision: `m365-source-v1-${"a".repeat(64)}`,
    source: { isDraft: false },
    eligible: true,
    replied: false,
    newerIncoming: false,
  };
  f.complete = async () => ({
    text: JSON.stringify({
      actionable: true,
      summary: "Fixture",
      research: [],
      questions: [],
      draft: null,
    }),
    stopReason: "stop",
    execution: { mode: "direct-provider" },
  });
  f.handler = createPersonalMailHttpHandler(
    { config: f.config, runtime: { llm: { complete: (input) => f.complete(input) } } },
    {
      createSession: async (input, deps) => {
        f.sessions++;
        assert.deepEqual(input, { shadowAttestation: attestation });
        await deps.resolveGrant(input);
        return {
          scope: { mailbox: "owner@example.com", principalId: "owner@example.com" },
          assertCurrent: async () => {
            f.current++;
          },
          discover: async (query) => ({ received: query }),
          traceThread: async (query) => ({ received: query }),
          readAttachment: async (query) => ({ received: query }),
          readThread: async () => f.source,
          createReplyDraft: async () => {
            throw new Error("sensitive provider content");
          },
        };
      },
      fetch: async (url, init) => {
        f.calls.push({ url, init });
        return Response.json({ fixture: true, actions: f.actions });
      },
    },
  );
  f.call = async (input = body, headers = {}, enabled = true) => {
    f.config.plugins.entries["cellect-requester-google"].config.personalMail.enabled = enabled;
    const req = Readable.from([
      Buffer.from(typeof input === "string" ? input : JSON.stringify(input)),
    ]);
    req.headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...headers,
    };
    req.method = "POST";
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) {
        this.headers[k] = v;
      },
      end(value) {
        this.body = JSON.parse(value);
      },
    };
    await f.handler(req, res);
    return res;
  };
  return f;
}
test("private HTTP route is disabled by default and authenticates before mailbox lookup", async () => {
  const f = fixture();
  assert.equal((await f.call(body, {}, false)).statusCode, 404);
  assert.equal((await f.call(body, { authorization: "Bearer wrong" })).statusCode, 401);
  f.config.hooks.enabled = false;
  assert.equal((await f.call()).statusCode, 404);
  assert.equal(f.sessions, 0);
  assert.equal(f.calls.length, 0);
});
test("probe redeems only the attestation through the configured tenant broker", async () => {
  const f = fixture(),
    res = await f.call();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.body.verifiedMailbox, "owner@example.com");
  assert.equal(f.calls[0].url, "https://fi.test/fi/api/mail-agent/background-grant");
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { shadowAttestation: attestation });
  assert.equal(f.calls[0].init.redirect, "error");
});

test("legacy channel/generation requests and malformed attestations are refused before any session", async () => {
  const f = fixture();
  assert.equal(
    (await f.call({ channelId: "c1", generation: 1, action: "probe", input: {} })).statusCode,
    400,
  );
  assert.equal((await f.call({ ...body, channelId: "c1", generation: 1 })).statusCode, 400);
  for (const bad of [undefined, "", "fsa:job-1:short", `fsb:job-1:${"A".repeat(43)}`, 1])
    assert.equal((await f.call({ ...body, shadowAttestation: bad })).statusCode, 400);
  assert.equal(f.sessions, 0);
  assert.equal(f.calls.length, 0);
});

test("infer and draft HTTP actions are gone", async () => {
  const f = fixture();
  assert.equal(
    (
      await f.call({
        ...body,
        action: "infer",
        input: {
          messageId: "fixture-message",
          sourceRevision: f.source.revision,
          evidence: [],
          previousQuestions: [],
        },
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await f.call({
        ...body,
        action: "draft",
        input: {
          messageId: "fixture-message",
          sourceRevision: "s",
          operationId: "a".repeat(64),
          bodyText: "x",
          replyAll: false,
        },
      })
    ).statusCode,
    400,
  );
  assert.equal(f.sessions, 0);
});

test("each action is checked against the direct grant's actions on every Fi resolution", async () => {
  const messageInput = { messageId: "fixture-message" };
  const attachmentInput = {
    messageId: "source-message",
    attachmentId: "attachment-1",
    sourceRevision: `m365-source-v1-${"a".repeat(64)}`,
  };
  const cases = [
    ["probe", {}, "mail.discover"],
    ["discover", { startedAt: "2026-11-08T00:00:00Z", cursor: "c" }, "mail.discover"],
    ["thread", messageInput, "mail.read"],
    ["attachment", attachmentInput, "mail.read"],
    ["recover", { messageId: "fixture-message", operationId: "a".repeat(64) }, "mail.recover"],
    [
      "trace",
      { threadId: "thread-12345", sinceAt: "2026-11-10T09:00:00Z", draftId: "draft-12345" },
      "mail.trace",
    ],
  ];
  for (const [action, input, needed] of cases) {
    const f = fixture();
    f.actions = ["mail.discover", "mail.read", "mail.recover", "mail.trace"].filter(
      (a) => a !== needed,
    );
    assert.equal(
      (await f.call({ ...body, action, input })).statusCode,
      503,
      `${action} without ${needed}`,
    );
    f.actions = [needed];
    f.calls.length = 0;
    const ok = await f.call({ ...body, action, input });
    assert.notEqual(ok.statusCode, 400, action);
  }
  const f = fixture();
  f.actions = ["mail.read", "mail.draft"];
  assert.equal((await f.call({ ...body, action: "thread", input: messageInput })).statusCode, 503);
  f.actions = ["mail.read", "mail.attach"];
  assert.equal((await f.call({ ...body, action: "thread", input: messageInput })).statusCode, 503);
});

test("untrusted callers cannot name a mailbox, expand to sending or receive provider errors", async () => {
  const f = fixture();
  assert.equal((await f.call({ ...body, mailbox: "other@example.com" })).statusCode, 400);
  assert.equal((await f.call({ ...body, action: "send" })).statusCode, 400);
  f.actions = ["mail.read"];
  const failed = await f.call({
    ...body,
    action: "thread",
    input: { messageId: "fixture-message" },
  });
  assert.equal(failed.statusCode, 200);
  f.actions = ["mail.discover"];
  const refused = await f.call({
    ...body,
    action: "thread",
    input: { messageId: "fixture-message" },
  });
  assert.equal(refused.statusCode, 503);
  assert.equal(JSON.stringify(refused.body).includes("sensitive"), false);
});
test("oversized or malformed bodies never reach the mailbox adapter", async () => {
  const f = fixture();
  assert.equal((await f.call("{")).statusCode, 400);
  assert.equal((await f.call("x".repeat(3_000_001))).statusCode, 413);
  assert.equal(f.sessions, 0);
});

test("attachment requests require exact source custody and cannot choose a mailbox", async () => {
  const f = fixture();
  const input = {
    messageId: "source-message",
    attachmentId: "attachment-1",
    sourceRevision: `m365-source-v1-${"a".repeat(64)}`,
  };
  assert.deepEqual((await f.call({ ...body, action: "attachment", input })).body, {
    received: input,
  });
  const historical = { ...input, contextMessageId: "earlier-message" };
  assert.deepEqual((await f.call({ ...body, action: "attachment", input: historical })).body, {
    received: historical,
  });
  assert.equal(
    (
      await f.call({
        ...body,
        action: "attachment",
        input: { ...historical, contextMessageId: "../outside" },
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await f.call({
        ...body,
        action: "attachment",
        input: { ...input, mailbox: "other@example.com" },
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await f.call({
        ...body,
        action: "attachment",
        input: { ...input, sourceRevision: "unverified" },
      })
    ).statusCode,
    400,
  );
});

test("trace takes only a thread, a start time and an optional draft id", async () => {
  const f = fixture();
  f.actions = ["mail.trace"];
  const ok = await f.call({
    ...body,
    action: "trace",
    input: { threadId: "thread-12345", sinceAt: "2026-11-10T09:00:00Z" },
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body.received, {
    threadId: "thread-12345",
    sinceAt: "2026-11-10T09:00:00Z",
    draftId: null,
  });
  for (const input of [
    { threadId: "thread-12345" },
    { threadId: "x y", sinceAt: "2026-11-10T09:00:00Z" },
    { threadId: "thread-12345", sinceAt: "nope" },
    { threadId: "thread-12345", sinceAt: "2026-11-10T09:00:00Z", mailbox: "o@example.com" },
    { threadId: "thread-12345", sinceAt: "2026-11-10T09:00:00Z", draftId: "a/b" },
  ])
    assert.equal(
      (await f.call({ ...body, action: "trace", input })).statusCode,
      400,
      JSON.stringify(input),
    );
});

test("prediction support is opt-in so older strict Fi clients keep their original proof shape", async () => {
  const f = fixture();
  assert.equal((await f.call()).body.predictionReport, undefined);
  assert.equal(
    (await f.call(body, { "x-fi-mail-report-version": "2" })).body.predictionReport,
    true,
  );
});
