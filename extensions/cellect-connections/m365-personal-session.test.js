import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPersonalMailSession } from "./m365-personal-session.js";

const mailbox = "owner@example.com",
  messageId = "incoming-message-1";
const input = { channelId: "channel-1", generation: 1 };
const address = (address) => ({ emailAddress: { address } });
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "personal-mail-session-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const f = {
    active: true,
    fetches: [],
    posts: [],
    draft: null,
    profileOwner: mailbox,
    config: {
      personalMail: { enabled: true, orgId: "org-a", environment: "prod" },
      m365Mail: {
        auditLog: path.join(directory, "audit.jsonl"),
        connections: {
          [mailbox]: {
            clientId: "fixture-client",
            tenantId: "fixture-tenant",
            tokenCachePath: "/fixture/owner-cache",
          },
        },
      },
    },
    grant: {
      scope: {
        orgId: "org-a",
        environment: "prod",
        principalId: mailbox,
        mailbox,
        provider: "m365",
      },
      ...input,
      actions: ["read", "research", "track", "draft", "ask"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  };
  const source = {
    id: messageId,
    conversationId: "thread-1",
    receivedDateTime: "2026-11-08T00:00:00Z",
    isDraft: false,
    from: address("sender@example.com"),
    toRecipients: [address(mailbox)],
    ccRecipients: [],
    replyTo: [],
    body: { contentType: "text", content: "Synthetic fixture request" },
    subject: "Fixture",
    hasAttachments: false,
    parentFolderId: "inbox-folder",
  };
  f.deps = {
    readConfig: () => f.config,
    resolveGrant: async (value) => {
      assert.deepEqual(value, input);
      if (!f.active) throw new Error("revoked");
      return structuredClone(f.grant);
    },
    token: async (connection) => {
      assert.equal(connection.tokenCachePath, "/fixture/owner-cache");
      return "synthetic-token";
    },
    audit: async () => {},
    fetch: async (url, init) => {
      f.fetches.push(url);
      const u = new URL(url);
      assert.equal(u.origin, "https://graph.microsoft.com");
      assert.equal(init.redirect, "error");
      if (u.pathname === "/v1.0/me")
        return Response.json({ id: "provider-owner", mail: f.profileOwner });
      if (u.pathname.endsWith("/createReply")) {
        const payload = JSON.parse(init.body);
        f.posts.push(payload);
        f.draft = {
          ...source,
          id: "fixture-draft-1",
          isDraft: true,
          changeKey: "revision-1",
          from: address(mailbox),
          toRecipients: [source.from],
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
      if (u.pathname.endsWith("/messages/delta"))
        return Response.json({
          value: [],
          "@odata.deltaLink":
            "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fixture",
        });
      throw new Error("unexpected provider route");
    },
  };
  return f;
}

test("background session uses only the enrolled owner's connection and exposes no send surface", async (t) => {
  const f = await fixture(t),
    session = await createPersonalMailSession(input, f.deps);
  assert.equal(session.providerOwnerId, "provider-owner");
  assert.deepEqual(
    Object.keys(session).sort(),
    [
      "scope",
      "providerOwnerId",
      "assertCurrent",
      "discover",
      "readThread",
      "readAttachment",
      "createReplyDraft",
      "recoverReplyDraft",
      "attachToDraft",
      "traceThread",
    ].sort(),
  );
  const snapshot = await session.readThread(messageId);
  assert.equal(snapshot.eligible, true);
  const result = await session.createReplyDraft({
    messageId,
    sourceRevision: snapshot.revision,
    operationId: "a".repeat(64),
    bodyText: "First <fixture> paragraph\n\nSecond paragraph",
  });
  assert.equal(result.verified, true);
  assert.equal(result.sent, false);
  assert.deepEqual(f.posts[0].message.body, {
    contentType: "html",
    content: "<p>First &lt;fixture&gt; paragraph</p>\n<p>Second paragraph</p>",
  });
  assert.equal(f.posts[0].message.from.emailAddress.address, mailbox);
  assert.equal(f.posts[0].message.toRecipients, undefined);
  await assert.rejects(
    session.createReplyDraft({
      messageId,
      sourceRevision: snapshot.revision,
      operationId: "b".repeat(64),
      bodyText: "Another",
    }),
    /superseded/,
  );
  assert.equal(f.posts.length, 1);
  assert.equal(
    (await session.recoverReplyDraft({ messageId, operationId: "a".repeat(64) })).ownership,
    "user_review",
  );
  f.draft.changeKey = "user-edit";
  assert.equal(
    (await session.recoverReplyDraft({ messageId, operationId: "a".repeat(64) })).ownership,
    "user_review",
  );
  f.draft.isDraft = false;
  assert.equal(
    (await session.recoverReplyDraft({ messageId, operationId: "a".repeat(64) })).isDraft,
    false,
  );
  assert.equal(f.posts.length, 1);
});

test("recovery reports no write-started entry as absent and can find a draft after lost verification", async (t) => {
  const f = await fixture(t),
    session = await createPersonalMailSession(input, f.deps);
  assert.deepEqual(await session.recoverReplyDraft({ messageId, operationId: "c".repeat(64) }), {
    state: "absent",
  });
  const snapshot = await session.readThread(messageId),
    originalFetch = f.deps.fetch;
  // The session captures fetch; the fixture makes verification fail after POST.
  const originalAudit = f.deps.audit;
  f.deps.audit = async (event) => {
    await originalAudit(event);
  };
  const session2 = await createPersonalMailSession(input, {
    ...f.deps,
    fetch: async (url, init) => {
      if (url.includes("/messages/fixture-draft-1")) throw new Error("lost verification response");
      return originalFetch(url, init);
    },
  });
  await assert.rejects(
    session2.createReplyDraft({
      messageId,
      sourceRevision: snapshot.revision,
      operationId: "d".repeat(64),
      bodyText: "Synthetic draft",
    }),
    /lost verification/,
  );
  const recovered = await session.recoverReplyDraft({ messageId, operationId: "d".repeat(64) });
  assert.equal(recovered.state, "found");
  assert.equal(recovered.ownership, "user_review");
  assert.ok(Array.isArray(recovered.recipients));
  f.draft.toRecipients = [{ emailAddress: { name: "Ann", address: "Ann@Outside.example" } }];
  f.draft.ccRecipients = [
    { emailAddress: { address: "ann@outside.example" } },
    { emailAddress: { address: "B@x.example" } },
  ];
  f.draft.bccRecipients = [{ emailAddress: { address: "c@y.example" } }];
  const withRecipients = await session.recoverReplyDraft({
    messageId,
    operationId: "d".repeat(64),
  });
  assert.deepEqual(withRecipients.recipients, [
    "ann@outside.example",
    "b@x.example",
    "c@y.example",
  ]);
  assert.equal(JSON.stringify(withRecipients).includes('Ann"'), false);
  assert.equal(f.posts.length, 1);
  await assert.rejects(
    session.recoverReplyDraft({ messageId: "unrelated-message", operationId: "d".repeat(64) }),
    /scope_mismatch/,
  );
});

test("mailbox/grant/provider mismatch fails before reading any message", async (t) => {
  for (const change of [
    (f) => (f.grant.scope.orgId = "other"),
    (f) => (f.grant.scope.environment = "staging"),
    (f) => (f.grant.scope.principalId = "someone@example.com"),
    (f) => f.grant.actions.push("send"),
    (f) => f.grant.generation++,
    (f) => (f.grant.expiresAt = "2000-01-01T00:00:00Z"),
    (f) => (f.profileOwner = "other@example.com"),
    (f) => delete f.config.m365Mail.connections[mailbox],
  ]) {
    const f = await fixture(t);
    change(f);
    await assert.rejects(createPersonalMailSession(input, f.deps));
    assert.equal(
      f.fetches.some((url) => url.includes("/messages")),
      false,
    );
  }
});

test("revocation and in-place connection changes fence a previously opened session", async (t) => {
  const f = await fixture(t),
    session = await createPersonalMailSession(input, f.deps);
  f.active = false;
  await assert.rejects(session.readThread(messageId), /revoked/);
  f.active = true;
  f.config.m365Mail.connections[mailbox].tokenCachePath = "/fixture/replaced";
  await assert.rejects(session.readThread(messageId), /connection_changed/);
  assert.equal(f.fetches.length, 1);
});

test("body-supplied mailbox and disabled background configuration cannot select credentials", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    createPersonalMailSession({ ...input, mailbox }, f.deps),
    /invalid_enrollment/,
  );
  f.config.personalMail.enabled = false;
  await assert.rejects(createPersonalMailSession(input, f.deps), /background_disabled/);
  assert.equal(f.fetches.length, 0);
});

test("direct binding needs only a shadow attestation; attachments are allowlisted to the session's own new draft", async (t) => {
  const attestation = `fsa:job-1:${"A".repeat(43)}`,
    direct = { shadowAttestation: attestation };
  const f = await fixture(t);
  f.deps.resolveGrant = async (value) => {
    assert.deepEqual(value, direct);
    const { channelId, generation, ...rest } = f.grant;
    return structuredClone(rest);
  };
  const session = await createPersonalMailSession(direct, f.deps);
  await assert.rejects(
    createPersonalMailSession({ shadowAttestation: "fsa:x:short" }, f.deps),
    /invalid_enrollment/,
  );
  await assert.rejects(
    createPersonalMailSession({ shadowAttestation: attestation, channelId: "c" }, f.deps),
    /invalid_enrollment/,
  );
  const file = { name: "a.pdf", contentType: "application/pdf", bytes: Buffer.from("x") };
  await assert.rejects(session.attachToDraft("fixture-draft-1", [file]), /attach_forbidden/);
  const snapshot = await session.readThread(messageId);
  const created = await session.createReplyDraft({
    messageId,
    sourceRevision: snapshot.revision,
    operationId: "a".repeat(64),
    bodyText: "Body",
  });
  await assert.rejects(session.attachToDraft("other-draft-123", [file]), /attach_forbidden/);
  assert.equal(created.messageId, "fixture-draft-1");
});

const folder = (id) => ({ id });
function traceFetch(f, state) {
  const base = f.deps.fetch;
  return async (url, init) => {
    const u = new URL(url);
    f.fetches.push(url);
    assert.match(init.headers.Prefer, /IdType="ImmutableId"/, "trace reads use immutable ids");
    assert.equal(init.method, "GET");
    if (u.pathname === "/v1.0/me/mailFolders/drafts") return Response.json(folder("drafts-folder"));
    if (u.pathname === "/v1.0/me/mailFolders/deleteditems")
      return Response.json(folder("deleted-folder"));
    if (u.pathname === "/v1.0/me/mailFolders/sentitems")
      return Response.json(folder("sent-folder"));
    if (u.pathname === "/v1.0/me/mailFolders/sentitems/messages") {
      assert.match(decodeURIComponent(u.search), /conversationId eq 'thread-1'/);
      return Response.json({ value: state.sent });
    }
    if (u.pathname === "/v1.0/me/messages/immutable-draft-1") {
      if (state.draft === "gone") return new Response("{}", { status: 404 });
      return Response.json(state.draft);
    }
    return base(url, init);
  };
}
const msg = (over = {}) => ({
  id: "immutable-draft-1",
  conversationId: "thread-1",
  isDraft: true,
  parentFolderId: "drafts-folder",
  lastModifiedDateTime: "2026-11-10T10:00:00Z",
  sentDateTime: null,
  from: address(mailbox),
  body: { contentType: "text", content: "Hello draft" },
  ...over,
});

test("trace reads the draft by immutable id and the owner's sent items in the thread, and writes nothing", async (t) => {
  const f = await fixture(t),
    state = { draft: msg(), sent: [] };
  const session = await createPersonalMailSession(input, {
    ...f.deps,
    fetch: traceFetch(f, state),
  });
  let out = await session.traceThread({
    threadId: "thread-1",
    sinceAt: "2026-11-10T09:00:00Z",
    draftId: "immutable-draft-1",
  });
  assert.deepEqual(out.draft, {
    id: "immutable-draft-1",
    location: "drafts",
    isDraft: true,
    lastModifiedAt: "2026-11-10T10:00:00.000Z",
    sentAt: null,
    body: "Hello draft",
  });
  assert.deepEqual(out.sent, []);
  assert.equal(out.mailbox, mailbox);
  // Sent unchanged: same immutable id now lives in Sent Items.
  state.draft = msg({
    isDraft: false,
    parentFolderId: "sent-folder",
    sentDateTime: "2026-11-10T11:00:00Z",
  });
  state.sent = [
    msg({ isDraft: false, parentFolderId: "sent-folder", sentDateTime: "2026-11-10T11:00:00Z" }),
    msg({ id: "old-sent-1234", isDraft: false, sentDateTime: "2026-11-01T00:00:00Z" }),
    msg({
      id: "someone-else-1",
      isDraft: false,
      sentDateTime: "2026-11-10T12:00:00Z",
      from: address("other@example.com"),
    }),
    msg({
      id: "other-thread-1",
      conversationId: "thread-2",
      isDraft: false,
      sentDateTime: "2026-11-10T12:00:00Z",
    }),
  ];
  out = await session.traceThread({
    threadId: "thread-1",
    sinceAt: "2026-11-10T09:00:00Z",
    draftId: "immutable-draft-1",
  });
  assert.equal(out.draft.location, "sentitems");
  assert.equal(out.draft.isDraft, false);
  assert.deepEqual(
    out.sent.map((m) => m.id),
    ["immutable-draft-1"],
  );
  // Deleted, then purged.
  state.draft = msg({ parentFolderId: "deleted-folder" });
  state.sent = [];
  assert.equal(
    (
      await session.traceThread({
        threadId: "thread-1",
        sinceAt: "2026-11-10T09:00:00Z",
        draftId: "immutable-draft-1",
      })
    ).draft.location,
    "deleteditems",
  );
  state.draft = "gone";
  assert.deepEqual(
    (
      await session.traceThread({
        threadId: "thread-1",
        sinceAt: "2026-11-10T09:00:00Z",
        draftId: "immutable-draft-1",
      })
    ).draft,
    {
      id: "immutable-draft-1",
      location: "gone",
      isDraft: false,
      lastModifiedAt: null,
      sentAt: null,
      body: "",
    },
  );
  // No draft id: the thread's sent items only.
  assert.equal(
    (await session.traceThread({ threadId: "thread-1", sinceAt: "2026-11-10T09:00:00Z" })).draft,
    null,
  );
  assert.equal(f.posts.length, 0);
});

test("trace refuses a draft that is another conversation's or not the owner's", async (t) => {
  const f = await fixture(t),
    state = { draft: msg({ conversationId: "thread-9" }), sent: [] };
  const session = await createPersonalMailSession(input, {
    ...f.deps,
    fetch: traceFetch(f, state),
  });
  await assert.rejects(
    session.traceThread({
      threadId: "thread-1",
      sinceAt: "2026-11-10T09:00:00Z",
      draftId: "immutable-draft-1",
    }),
    /trace_scope_mismatch/,
  );
  state.draft = msg({ from: address("sender@example.com") });
  await assert.rejects(
    session.traceThread({
      threadId: "thread-1",
      sinceAt: "2026-11-10T09:00:00Z",
      draftId: "immutable-draft-1",
    }),
    /trace_scope_mismatch/,
  );
  await assert.rejects(
    session.traceThread({ threadId: "thread-1", sinceAt: "not a date" }),
    /invalid_trace/,
  );
});

test("recover returns the proposal text for Fi's private trace, requested as text with immutable ids", async (t) => {
  const f = await fixture(t),
    session = await createPersonalMailSession(input, f.deps);
  const snapshot = await session.readThread(messageId);
  await session.createReplyDraft({
    messageId,
    sourceRevision: snapshot.revision,
    operationId: "e".repeat(64),
    bodyText: "Proposed words",
  });
  const seen = [];
  const session2 = await createPersonalMailSession(input, {
    ...f.deps,
    fetch: async (url, init) => {
      seen.push({ url, prefer: init.headers.Prefer });
      return f.deps.fetch(url, init);
    },
  });
  const found = await session2.recoverReplyDraft({ messageId, operationId: "e".repeat(64) });
  assert.equal(found.state, "found");
  assert.match(found.proposalText, /Proposed words/);
  assert.match(
    seen.find((c) => c.url.includes("/messages/fixture-draft-1")).prefer,
    /IdType="ImmutableId".*body-content-type="text"/,
  );
});
