import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sealCache } from "./cellect-mail.js";
import plugin from "./index.js";
import { draftRevision } from "./m365-actions.js";

const OWNER = "owner@cellect.ai",
  ALIAS = "owner@shape.example",
  DRAFT = "immutable-draft-id";

// Exercise the actual registered, guarded tool and provider transport, not a
// second implementation of revision/sender checks or a mocked mailWrite.
async function registered(t, run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "m365-draft-contract-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const tokenCachePath = path.join(dir, "cache.json");
  await fs.writeFile(
    tokenCachePath,
    sealCache(
      {
        AccessToken: {
          one: {
            client_id: "client",
            target: "Mail.ReadWrite Mail.Send",
            secret: "synthetic-provider-token",
            expires_on: String(Date.now() / 1000 + 3600),
          },
        },
        RefreshToken: { one: { client_id: "client", secret: "synthetic-refresh" } },
      },
      null,
      Date.now(),
    ),
  );
  const state = {
    id: DRAFT,
    changeKey: "CQAAAB-long-native-key-never-returned-fryO",
    "@odata.etag": 'W/"revision-1"',
    isDraft: true,
    subject: "Subject",
    from: { emailAddress: { address: OWNER } },
    toRecipients: [{ emailAddress: { address: "recipient@example.com" } }],
    body: { contentType: "html", content: "<p>Body</p>" },
  };
  const calls = [],
    attachments = new Map();
  let revision = 1,
    rejectWrite = false,
    rewriteSender = false,
    rewriteDraft = false,
    primary = OWNER;
  const bump = () => {
    state.changeKey = `native-version-${++revision}`;
    state["@odata.etag"] = `W/"revision-${revision}"`;
  };
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers });
    assert.equal(new URL(url).hostname, "graph.microsoft.com");
    assert.ok(!url.includes("/users/"));
    assert.equal(init.headers.Prefer, 'IdType="ImmutableId"');
    const route = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const json = (value) =>
      new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    if (route === "/v1.0/me")
      return json({
        mail: primary,
        userPrincipalName: OWNER,
        proxyAddresses: [`SMTP:${OWNER}`, `smtp:${ALIAS}`, "SIP:foreign@example.com"],
        otherMails: ["contact@example.com"],
      });
    if (route.endsWith("/sentitems")) return json({ id: "sent-items-id" });
    if (route.endsWith("/$value")) return new Response(attachments.values().next().value.bytes);
    if (route.endsWith("/attachments")) {
      if (init.method === "POST") {
        assert.equal(init.headers["if-match"], state["@odata.etag"]);
        attachments.set("attachment-immutable-id", {
          id: "attachment-immutable-id",
          name: body.name,
          contentType: body.contentType,
          bytes: Buffer.from(body.contentBytes, "base64"),
        });
        bump();
        return json({ id: "attachment-immutable-id" });
      }
      return json({
        value: [...attachments.values()].map(({ bytes, ...file }) => ({
          ...file,
          size: bytes.length,
        })),
      });
    }
    if (route.endsWith("/send")) {
      assert.equal(init.headers["if-match"], state["@odata.etag"]);
      state.isDraft = false;
      state.sentDateTime = "2026-10-21T00:00:00Z";
      state.parentFolderId = "sent-items-id";
      if (rewriteSender) state.from.emailAddress.address = OWNER;
      return new Response(null, { status: 202 });
    }
    if (init.method === "PATCH" || init.method === "POST") {
      if (rejectWrite) throw new Error("socket closed after submission");
      if (init.method === "PATCH") assert.equal(init.headers["if-match"], state["@odata.etag"]);
      Object.assign(state, body.message ?? body);
      bump();
      if (rewriteDraft) state.from.emailAddress.address = OWNER;
    }
    return json(state);
  });
  let factory;
  plugin.register({
    registerTool(fn) {
      factory = fn;
    },
  });
  const tools = factory({
    agentId: "cellect-fi-admin",
    messageChannel: "slack",
    requesterSenderId: "UOWNER12345",
    config: {
      plugins: {
        entries: {
          "cellect-requester-google": {
            config: {
              agents: [],
              m365Mail: {
                agents: ["cellect-fi-admin"],
                requesters: { UOWNER12345: OWNER },
                auditLog: path.join(dir, "audit.jsonl"),
                connections: {
                  [OWNER]: { clientId: "client", tenantId: "tenant", tokenCachePath },
                },
              },
            },
          },
        },
      },
    },
  });
  const tool = tools.find((value) => value.name === "m365_mail");
  let operation = 0;
  const execute = async (input) =>
    (
      await tool.execute("registered", {
        ...input,
        ...(!["read", "account"].includes(input.action) && !input.operationId
          ? { operationId: `contract_operation_${++operation}` }
          : {}),
      })
    ).details;
  await run({
    execute,
    state,
    calls,
    bump,
    tool,
    rejectWrites: () => {
      rejectWrite = true;
    },
    rewriteSender: () => {
      rewriteSender = true;
    },
    rewriteDraft: () => {
      rewriteDraft = true;
    },
    primary: (value) => {
      primary = value;
    },
  });
}

test("registered tool reads a complete nonsecret revision then updates and attaches sequentially", (t) =>
  registered(t, async (h) => {
    const read = await h.execute({ action: "read", messageId: DRAFT });
    assert.match(read.draftRevision, /^draft-v1-[a-f0-9]{64}$/);
    assert.equal(read.changeKey, undefined);
    assert.ok(!JSON.stringify(read).includes(h.state.changeKey));
    const updated = await h.execute({
      action: "update_draft",
      draftId: DRAFT,
      expectedRevision: read.draftRevision,
      bodyText: "First.\n\nSecond.",
    });
    assert.notEqual(updated.draftRevision, read.draftRevision);
    assert.equal(h.state.body.content, "<p>First.</p>\n<p>Second.</p>");
    const attached = await h.execute({
      action: "attach",
      draftId: DRAFT,
      expectedRevision: updated.draftRevision,
      attachment: {
        name: "support.txt",
        contentType: "text/plain",
        contentBase64: Buffer.from("attachment proof").toString("base64"),
      },
    });
    assert.notEqual(attached.draftRevision, updated.draftRevision);
    assert.equal(attached.verified, true);
    assert.equal(attached.sent, false);
    await assert.rejects(
      h.execute({
        action: "update_draft",
        draftId: DRAFT,
        expectedRevision: updated.draftRevision,
        subject: "Stale",
      }),
      /Draft changed/,
    );
    await assert.rejects(
      h.execute({ action: "send_draft", draftId: DRAFT, expectedRevision: "draft-v1-shortened" }),
      /Draft changed/,
    );
    assert.ok(!h.calls.some((call) => call.url.endsWith("/send")));
  }));

test("registered tool creates and replies with verified own SMTP alias, retaining HTML and unsent state", (t) =>
  registered(t, async (h) => {
    for (const action of ["draft", "reply_draft"]) {
      const result = await h.execute({
        action,
        from: ALIAS.toUpperCase(),
        subject: "Reply",
        messageId: "source-message-id",
        to: ["recipient@example.com"],
        bodyText: "Paragraph one.\n\nParagraph two.",
      });
      assert.equal(result.from, ALIAS);
      assert.equal(result.verified, true);
      assert.equal(result.sent, false);
      assert.match(result.draftRevision, /^draft-v1-[a-f0-9]{64}$/);
      assert.equal(result.changeKey, undefined);
    }
    const read = await h.execute({ action: "read", messageId: DRAFT });
    const result = await h.execute({
      action: "update_draft",
      draftId: DRAFT,
      expectedRevision: read.draftRevision,
      from: OWNER,
    });
    assert.equal(result.from, OWNER);
  }));

test("registered alias admission refuses contact/SIP/foreign addresses before any draft mutation", (t) =>
  registered(t, async (h) => {
    for (const from of ["contact@example.com", "foreign@example.com", "other@cellect.ai"]) {
      await assert.rejects(
        h.execute({ action: "draft", from, subject: "No", to: [OWNER], bodyText: "No" }),
        /provider-verified SMTP alias/,
      );
    }
    assert.ok(!h.calls.some((call) => ["POST", "PATCH"].includes(call.method)));
  }));

test("registered draft defaults to provider primary SMTP address when login UPN differs", (t) =>
  registered(t, async (h) => {
    h.primary(ALIAS);
    const result = await h.execute({
      action: "draft",
      subject: "Primary",
      to: [OWNER],
      bodyText: "Body",
    });
    assert.equal(result.from, ALIAS);
    assert.equal(result.verified, true);
    const read = await h.execute({ action: "read", messageId: DRAFT });
    const update = await h.execute({
      action: "update_draft",
      draftId: DRAFT,
      expectedRevision: read.draftRevision,
      subject: "Still primary",
    });
    assert.equal(update.from, ALIAS);
  }));

test("registered tool checks alias saved sender and preserves one-send receipts", (t) =>
  registered(t, async (h) => {
    const created = await h.execute({
      action: "draft",
      from: ALIAS,
      subject: "Alias",
      to: [OWNER],
      bodyText: "Body",
    });
    const input = {
      action: "send_draft",
      draftId: DRAFT,
      expectedRevision: created.draftRevision,
      operationId: "one_send_operation_001",
    };
    assert.equal((await h.execute(input)).verified, true);
    assert.equal((await h.execute(input)).replayed, true);
    assert.equal(h.calls.filter((call) => call.url.endsWith("/send")).length, 1);
  }));

test("registered tool does not call rewritten alias delivery verified", (t) =>
  registered(t, async (h) => {
    const created = await h.execute({
      action: "draft",
      from: ALIAS,
      subject: "Alias",
      to: [OWNER],
      bodyText: "Body",
    });
    h.rewriteSender();
    const result = await h.execute({
      action: "send_draft",
      draftId: DRAFT,
      expectedRevision: created.draftRevision,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.verified, false);
    assert.equal(result.status, "accepted-sender-mismatch-do-not-resend");
    assert.equal(result.expectedFrom, ALIAS);
    assert.equal(result.actualFrom, OWNER);
  }));

test("registered alias creation rejects a provider-rewritten sender and leaves it unsent", (t) =>
  registered(t, async (h) => {
    h.rewriteDraft();
    await assert.rejects(
      h.execute({ action: "draft", from: ALIAS, subject: "Alias", to: [OWNER], bodyText: "Body" }),
      /sender\/state could not be verified/,
    );
    assert.ok(!h.calls.some((call) => call.url.endsWith("/send")));
  }));

test("registered revision validation binds to the mailbox and message, not just the native key", (t) =>
  registered(t, async (h) => {
    for (const revision of [
      draftRevision(h.state, "other@cellect.ai"),
      draftRevision({ ...h.state, id: "other-draft-id" }, OWNER),
    ]) {
      await assert.rejects(
        h.execute({ action: "send_draft", draftId: DRAFT, expectedRevision: revision }),
        /Draft changed/,
      );
    }
    assert.ok(!h.calls.some((call) => call.url.endsWith("/send")));
  }));

test("registered tool preserves ambiguous draft write custody rather than retrying", (t) =>
  registered(t, async (h) => {
    h.rejectWrites();
    const input = {
      action: "draft",
      subject: "Uncertain",
      to: [OWNER],
      bodyText: "Body",
      operationId: "uncertain_operation_001",
    };
    await assert.rejects(h.execute(input), /socket closed/);
    await assert.rejects(h.execute(input), /may already have been applied/);
    assert.equal(h.calls.filter((call) => call.method === "POST").length, 1);
  }));
