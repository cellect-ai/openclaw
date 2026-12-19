import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sealCache } from "./cellect-mail.js";
import plugin from "./index.js";

const EMAIL = "alex@cellect.ai",
  GOOGLE = "alex@shape-technology.com",
  OWNER = "U0AD36FDHFC";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "operator-provider-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "gam-calls"),
    gam = path.join(dir, "gam");
  await fs.writeFile(gam, `#!/bin/sh\nprintf x >> '${marker}'\nprintf 'id,name,threadId\\n'\n`, {
    mode: 0o700,
  });
  const cache = path.join(dir, "cache.json");
  await fs.writeFile(
    cache,
    sealCache(
      {
        AccessToken: {
          one: {
            client_id: "fixture-client",
            target: "Mail.Read",
            expires_on: "9999999999",
            secret: "synthetic-access",
          },
        },
        RefreshToken: { one: { client_id: "fixture-client", secret: "synthetic-refresh" } },
      },
      null,
      0,
    ),
    { mode: 0o600 },
  );
  const connection = {
    clientId: "fixture-client",
    tenantId: "fixture-tenant",
    tokenCachePath: cache,
  };
  const config = {
    agents: ["cellect-main"],
    gamBinary: gam,
    gamConfigDir: dir,
    auditLog: path.join(dir, "google-audit"),
    requesters: { [OWNER]: GOOGLE },
    crossAccess: { "cellect-main": [OWNER] },
    tenantDomains: ["shape-technology.com", "shapeequity.com"],
    ownedAccountProfiles: {
      [EMAIL]: {
        approval: { method: "operator-approved" },
        googleAccounts: [GOOGLE],
        aliases: [GOOGLE],
      },
    },
    cellectMail: { mailbox: EMAIL, ownerSlackId: OWNER, ...connection },
    m365Mail: {
      agents: ["cellect-main"],
      requesters: {},
      auditLog: path.join(dir, "m365-audit"),
      connections: { [EMAIL]: connection },
      superadminOwners: [EMAIL],
      crossMailboxDomains: ["cellect.ai"],
      superadminConnections: { [EMAIL]: connection },
    },
  };
  const context = {
    agentId: "cellect-main",
    messageChannel: "matrix",
    agentAccountId: "shapesuperadminprod",
    runId: "fixture-run",
    nativeChannelId: "!selected-terra:matrix.test",
    requesterSenderId: "@verified:matrix.test",
    currentMessageId: "$event",
    sessionKey: "selected-terra-room",
  };
  let active = true,
    patch = {},
    afterProof;
  const proofs = [],
    graph = [];
  const cap = {
    mode: "text",
    assertCurrent() {
      if (!active) throw new Error("retired");
    },
    async authorizeRequester(policy) {
      this.assertCurrent();
      proofs.push(policy);
      await afterProof?.();
      this.assertCurrent();
      return {
        ok: true,
        agentId: context.agentId,
        orgId: "tenant-terra",
        credentialClass: "operator",
        googleRequester: {
          matrixUserId: context.requesterSenderId,
          email: EMAIL,
          policy,
          tier: "superadmin",
        },
        ...patch,
      };
    },
  };
  let factory;
  const fi = { operatorAgentId: "cellect-main" };
  const api = {
    config: {
      plugins: { entries: { "fi-user": { config: fi }, "cellect-requester-google": { config } } },
    },
    runtime: {
      channel: {
        runtimeContexts: {
          get: () => ({
            protocol: "fi-matrix-turn-v1",
            capture: (ctx) => (ctx.runId === context.runId ? cap : undefined),
          }),
        },
      },
    },
    registerTool: (value) => {
      factory = value;
    },
  };
  plugin.register(api);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/threads/agent-authorize")) {
      assert.equal(init.headers.authorization, "Bearer synthetic-operator-proof");
      return new Response(
        JSON.stringify(await cap.authorizeRequester(JSON.parse(init.body).googleRequester)),
      );
    }
    graph.push(String(url));
    return new Response(
      JSON.stringify(
        String(url).includes("/me?") ? { mail: EMAIL, userPrincipalName: EMAIL } : { value: [] },
      ),
    );
  });
  return {
    config,
    fi,
    context,
    proofs,
    graph,
    marker,
    tools: () => factory({ ...context }),
    patch: (value) => {
      patch = value;
    },
    afterProof: (value) => {
      afterProof = value;
    },
    retire: () => {
      active = false;
    },
    providerCalls: async () =>
      graph.length + (await fs.readFile(marker, "utf8").catch(() => "")).length,
  };
}

test("all four registered provider paths work in a different selected tenant with exact existing owner grants", async (t) => {
  const f = await fixture(t);
  const tools = f.tools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["requester_gmail", "requester_gdrive", "m365_mail", "cellect_mail"],
  );
  for (const tool of tools) {
    const result = await tool.execute("fixture", { action: "search", query: "synthetic" });
    assert.ok(result);
  }
  assert.ok(f.proofs.length >= 8 && f.proofs.every((policy) => policy === "own-accounts"));
  assert.ok((await fs.readFile(f.marker, "utf8")).length >= 2);
  assert.ok(f.graph.length >= 2 && f.graph.every((url) => !url.includes("/oauth2/")));
});

test("all four legacy event-proof callers use the same operator envelope without tenant pins", async (t) => {
  const f = await fixture(t);
  const previousMap = process.env.FI_THREADS_ENV_BY_ACCOUNT,
    previousToken = process.env.TEST_OPERATOR_PROOF;
  t.after(() => {
    if (previousMap === undefined) delete process.env.FI_THREADS_ENV_BY_ACCOUNT;
    else process.env.FI_THREADS_ENV_BY_ACCOUNT = previousMap;
    if (previousToken === undefined) delete process.env.TEST_OPERATOR_PROOF;
    else process.env.TEST_OPERATOR_PROOF = previousToken;
  });
  process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ shapesuperadminprod: "prod" });
  process.env.TEST_OPERATOR_PROOF = "synthetic-operator-proof";
  f.context.runId = undefined;
  f.fi.matrixEnvironments = {
    prod: { baseUrl: "https://fi.example/fi", brokerTokenEnv: "TEST_OPERATOR_PROOF" },
  };
  for (const tool of f.tools())
    assert.ok(await tool.execute("http-proof", { action: "search", query: "synthetic" }));
  assert.ok(f.proofs.length >= 8 && f.proofs.every((policy) => policy === "own-accounts"));
});

test("operator Google cross-mailbox preserves unique approved provider binding and original caller/domain/read-only checks", async (t) => {
  const f = await fixture(t);
  const gmail = f.tools().find((tool) => tool.name === "requester_gmail");
  await gmail.execute("cross", {
    action: "search",
    query: "synthetic",
    targetMailbox: "lorenzo@shapeequity.com",
  });
  for (const mutate of [
    () => {
      f.config.requesters.U0ANOTHER1 = GOOGLE;
    },
    () => {
      delete f.config.ownedAccountProfiles[EMAIL];
    },
    () => {
      f.config.crossAccess["cellect-main"] = [];
    },
  ]) {
    const saved = structuredClone(f.config);
    mutate();
    const before = await f.providerCalls();
    await assert.rejects(
      gmail.execute("denied", {
        action: "search",
        query: "synthetic",
        targetMailbox: "lorenzo@shapeequity.com",
      }),
    );
    assert.equal(await f.providerCalls(), before);
    Object.assign(f.config, saved);
  }
  await assert.rejects(
    gmail.execute("domain", {
      action: "search",
      query: "synthetic",
      targetMailbox: "other@external.example",
    }),
  );
  await assert.rejects(
    gmail.execute("write", {
      action: "draft",
      targetMailbox: "lorenzo@shapeequity.com",
      body: "synthetic",
    }),
  );
});

test("wrong class, empty org, other agent or requester cannot reach any provider", async (t) => {
  const f = await fixture(t),
    tools = f.tools();
  for (const patch of [
    { credentialClass: "tenant" },
    { credentialClass: undefined },
    { orgId: "" },
    { agentId: "cellect-fi-admin" },
    {
      googleRequester: {
        matrixUserId: "@other:matrix.test",
        email: EMAIL,
        policy: "own-accounts",
        tier: "superadmin",
      },
    },
    {
      googleRequester: {
        matrixUserId: f.context.requesterSenderId,
        email: "unconfigured@example.com",
        policy: "own-accounts",
        tier: "superadmin",
      },
    },
    {
      googleRequester: {
        matrixUserId: f.context.requesterSenderId,
        email: EMAIL,
        policy: "own-accounts",
        tier: "admin",
      },
    },
  ]) {
    f.patch(patch);
    for (const tool of tools)
      await assert.rejects(tool.execute("denied", { action: "search", query: "synthetic" }));
  }
  assert.equal(await f.providerCalls(), 0);
});

test("org drift, tenant pin insertion and native retirement after await stop provider dispatch", async (t) => {
  const f = await fixture(t),
    tools = f.tools();
  for (const tool of tools) {
    const start = f.proofs.length;
    f.patch({});
    f.afterProof(() => {
      if (f.proofs.length > start + 1) f.patch({ orgId: "other-tenant" });
    });
    await assert.rejects(tool.execute("org-change", { action: "search", query: "synthetic" }));
  }
  assert.equal(await f.providerCalls(), 0);
  f.patch({});
  f.afterProof(() => {
    f.fi.matrixTenantOrgId = "tenant-terra";
  });
  for (const tool of tools)
    await assert.rejects(tool.execute("pin-change", { action: "search", query: "synthetic" }));
  assert.equal(await f.providerCalls(), 0);
  delete f.fi.matrixTenantOrgId;
  f.afterProof(() => f.retire());
  for (const tool of tools)
    await assert.rejects(tool.execute("retired", { action: "search", query: "synthetic" }));
  assert.equal(await f.providerCalls(), 0);
});
