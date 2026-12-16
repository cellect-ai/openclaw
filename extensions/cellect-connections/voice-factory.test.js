import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sealCache } from "./cellect-mail.js";
import plugin from "./index.js";

const email = "speaker@example.com";
const base = {
  runId: "one",
  agentId: "cellect-fi-admin",
  agentAccountId: "admin",
  messageChannel: "matrix",
  requesterSenderId: "@speaker:matrix.test",
  nativeChannelId: "!room:matrix.test",
  sessionKey: "agent:cellect-fi-admin:matrix:channel:!room:matrix.test:thread:$root",
};
// Mock only the cross-plugin boundary. All model tools are the full registered
// factory products, including provider connector selection and account discovery.
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "voice-factory-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gam = path.join(dir, "gam");
  await fs.writeFile(gam, '#!/bin/sh\nprintf "id,name\\nfixture,synthetic\\n"\n', { mode: 0o700 });
  const cache = path.join(dir, "cache.json");
  await fs.writeFile(
    cache,
    sealCache(
      {
        AccessToken: {
          one: {
            client_id: "synthetic-client",
            target: "Mail.Read",
            expires_on: "9999999999",
            secret: "synthetic-access",
          },
        },
        RefreshToken: { one: { client_id: "synthetic-client", secret: "synthetic-refresh" } },
      },
      null,
      0,
    ),
  );
  const config = {
    agents: [base.agentId],
    gamBinary: gam,
    gamConfigDir: dir,
    auditLog: path.join(dir, "google-audit.jsonl"),
    ownedAccountProfiles: {
      [email]: { approval: { method: "operator-approved" }, googleAccounts: [email], aliases: [] },
    },
    m365Mail: {
      agents: [base.agentId],
      auditLog: path.join(dir, "m365-audit.jsonl"),
      connections: {
        [email]: {
          clientId: "synthetic-client",
          tenantId: "synthetic-tenant",
          tokenCachePath: cache,
        },
      },
    },
  };
  const calls = [],
    graph = [];
  let active = true,
    pending,
    retireAtProof = -1,
    proofPatch = {};
  const cap = {
    mode: "voice",
    assertCurrent() {
      if (!active) throw new Error("retired");
    },
    async authorizeRequester(policy, signal) {
      this.assertCurrent();
      signal?.throwIfAborted();
      calls.push(policy);
      if (pending) await pending;
      this.assertCurrent();
      signal?.throwIfAborted();
      return {
        ok: true,
        agentId: base.agentId,
        orgId: "tenant",
        googleRequester: {
          matrixUserId: base.requesterSenderId,
          get email() {
            if (calls.length === retireAtProof) active = false;
            return email;
          },
          policy,
          tier: "admin",
        },
        ...proofPatch,
      };
    },
  };
  let factory;
  const api = {
    config: {
      plugins: {
        entries: {
          "fi-user": { config: { matrixTenantOrgId: "tenant" } },
          "cellect-requester-google": { config },
        },
      },
    },
    runtime: {
      channel: {
        runtimeContexts: {
          get: (key) => {
            assert.deepEqual(key, { channelId: "matrix", capability: "fi-admitted-turn" });
            return {
              protocol: "fi-matrix-turn-v1",
              capture: (ctx) =>
                active &&
                ctx.runId === base.runId &&
                ctx.requesterSenderId === base.requesterSenderId
                  ? cap
                  : undefined,
            };
          },
        },
      },
    },
    registerTool: (f) => {
      factory = f;
    },
  };
  plugin.register(api);
  t.mock.method(globalThis, "fetch", async (url) => {
    graph.push(url);
    return new Response(
      JSON.stringify({
        mail: email,
        userPrincipalName: email,
        proxyAddresses: ["SMTP:" + email, "smtp:alias@example.com", "SIP:not-mail@example.com"],
        otherMails: ["contact@example.net"],
      }),
    );
  });
  return {
    patch: (patch) => {
      proofPatch = patch;
    },
    retireAfterProof: (n) => {
      retireAtProof = n;
    },
    tools: (ctx) => factory({ ...base, ...ctx }),
    calls,
    graph,
    retire: () => {
      active = false;
    },
    pause: () => {
      pending = new Promise((resolve) => {
        cap.release = resolve;
      });
      return () => cap.release();
    },
  };
}

test("registered factory exposes text/voice parity and runs Gmail, Drive and safe M365 account discovery", async (t) => {
  const f = await fixture(t);
  const voice = f.tools();
  assert.deepEqual(
    voice.map((x) => x.name),
    ["requester_gmail", "requester_gdrive", "m365_mail"],
  );
  assert.deepEqual(
    f.tools({ currentMessageId: "$text" }).map((x) => x.name),
    voice.map((x) => x.name),
  );
  for (const name of ["requester_gmail", "requester_gdrive"]) {
    const result = await voice
      .find((x) => x.name === name)
      .execute("synthetic", { action: "search", query: "synthetic" });
    assert.ok(result);
  }
  const result = (
    await voice.find((x) => x.name === "m365_mail").execute("synthetic", { action: "account" })
  ).details;
  assert.equal(result.mailbox, email);
  assert.deepEqual(result.aliases, ["alias@example.com"]);
  assert.deepEqual(result.otherContactEmails, ["contact@example.net"]);
  assert.ok(f.calls.length >= 6 && f.calls.every((x) => x === "own-accounts"));
  assert.ok(
    f.graph.length >= 2 &&
      f.graph.every((url) => url.includes("/me?") && !url.includes("/messages")),
  );
  assert.equal(f.tools({ runId: undefined }), null);
  assert.equal(f.tools({ runId: "other" }), null);
});

test("captured voice tools refuse retirement and aborted calls before provider requests", async (t) => {
  const f = await fixture(t),
    tools = f.tools();
  const abort = new AbortController();
  abort.abort();
  for (const tool of tools)
    await assert.rejects(
      tool.execute(
        "synthetic",
        { action: tool.name === "m365_mail" ? "account" : "search", query: "synthetic" },
        abort.signal,
      ),
    );
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.length, 0);
  f.retire();
  for (const tool of tools)
    await assert.rejects(
      tool.execute("synthetic", { action: "search", query: "synthetic" }),
      /retired/,
    );
});

test("registered M365 account discovery refuses replacement or abort during fresh proof", async (t) => {
  for (const action of ["retire", "abort"]) {
    const f = await fixture(t),
      tool = f.tools().find((x) => x.name === "m365_mail");
    const release = f.pause(),
      abort = new AbortController();
    const result = tool.execute("synthetic", { action: "account" }, abort.signal);
    if (action === "retire") f.retire();
    else abort.abort();
    release();
    await assert.rejects(result);
    assert.equal(f.graph.length, 0);
  }
});

test("registered M365 final provider dispatch rechecks authority after proof resolution", async (t) => {
  const f = await fixture(t),
    tool = f.tools().find((x) => x.name === "m365_mail");
  f.retireAfterProof(2);
  await assert.rejects(tool.execute("synthetic", { action: "account" }), /retired/);
  assert.equal(f.graph.length, 0);
});

test("registered voice proof never bypasses existing sender, tenant and mailbox policy", async (t) => {
  const f = await fixture(t),
    tools = f.tools();
  for (const patch of [
    { orgId: "other" },
    { agentId: "cellect-main" },
    {
      googleRequester: {
        matrixUserId: "@other:matrix.test",
        email,
        policy: "own-accounts",
        tier: "admin",
      },
    },
  ]) {
    f.patch(patch);
    for (const tool of tools)
      await assert.rejects(
        tool.execute("synthetic", {
          action: tool.name === "m365_mail" ? "account" : "search",
          query: "synthetic",
        }),
      );
  }
  f.patch({});
  for (const tool of tools)
    await assert.rejects(
      tool.execute("synthetic", {
        action: tool.name === "m365_mail" ? "account" : "search",
        targetMailbox: "stranger@example.com",
        query: "synthetic",
      }),
    );
  assert.equal(f.graph.length, 0);
});
