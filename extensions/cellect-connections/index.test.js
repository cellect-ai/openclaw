import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import plugin, {
  RequesterRefusal,
  clampResults,
  createGDriveTool,
  createGmailTool,
  parseCsv,
  resolveConfig,
  resolveMailbox,
  resolveTarget,
  resolveInvocationTarget,
} from "./index.js";

const ALEX = "U0AD36FDHFC";
const LORENZO = "U0ACZDSC9SA";
const config = resolveConfig({
  agents: ["cellect-fi-admin", "cellect-main"],
  requesters: {
    [ALEX]: "alex@shape-technology.com",
    [LORENZO.toLowerCase()]: "LorenzoSargenti@shapeequity.com",
  },
  crossAccess: { "cellect-fi-admin": [ALEX], "cellect-main": [ALEX] },
  tenantDomains: ["shapeequity.com", "shape-technology.com"],
  gamBinary: "/fake/gam",
  auditLog: "/nonexistent-dir-for-tests/\0audit.jsonl",
});

function context(overrides = {}) {
  return {
    agentId: "cellect-fi-admin",
    messageChannel: "slack",
    requesterSenderId: LORENZO,
    sessionKey: "agent:cellect-fi-admin:slack:channel:c1:thread:1",
    ...overrides,
  };
}

function fakeExec(result) {
  const calls = [];
  const exec = (binary, args, _options, callback) => {
    calls.push({ binary, args });
    const {
      code = 0,
      stdout = "",
      stderr = "",
    } = typeof result === "function" ? result(args) : result;
    const error = code === 0 ? null : Object.assign(new Error("exit"), { code });
    callback(error, stdout, stderr);
  };
  return { exec, calls };
}

test("mailbox comes from the trusted Slack sender, never from input", () => {
  assert.deepEqual(resolveMailbox(config, context()), {
    sender: LORENZO,
    mailbox: "lorenzosargenti@shapeequity.com",
  });
  assert.equal(
    resolveMailbox(config, context({ agentId: "cellect-main", requesterSenderId: ALEX })).mailbox,
    "alex@shape-technology.com",
  );
});

test("unmapped senders, other channels and other agents are refused", () => {
  assert.throws(
    () => resolveMailbox(config, context({ requesterSenderId: "U0NOTMAPPED1" })),
    (error) => error instanceof RequesterRefusal && /no Google mailbox mapped/.test(error.message),
  );
  assert.throws(
    () => resolveMailbox(config, context({ messageChannel: "matrix" })),
    RequesterRefusal,
  );
  assert.throws(
    () => resolveMailbox(config, context({ agentId: "cellect-fi-user" })),
    RequesterRefusal,
  );
  assert.throws(() => resolveMailbox(config, context({ requesterSenderId: "" })), RequesterRefusal);
});

test("only Alex can name a Shape mailbox for admin read, never a draft or external account", () => {
  const alex = context({ requesterSenderId: ALEX });
  assert.deepEqual(resolveTarget(config, alex, "LorenzoSargenti@shapeequity.com", "search"), {
    sender: ALEX,
    mailbox: "lorenzosargenti@shapeequity.com",
    crossMailbox: true,
  });
  assert.throws(
    () => resolveTarget(config, context(), "alex@shape-technology.com", "read"),
    RequesterRefusal,
  );
  assert.throws(() => resolveTarget(config, alex, "other@example.com", "read"), RequesterRefusal);
  assert.throws(
    () => resolveTarget(config, alex, "lorenzosargenti@shapeequity.com", "draft"),
    RequesterRefusal,
  );
  assert.throws(
    () =>
      resolveTarget(
        config,
        context({ agentId: "cellect-fi-user", requesterSenderId: ALEX }),
        "lorenzosargenti@shapeequity.com",
        "search",
      ),
    RequesterRefusal,
  );
});

test("cross-mailbox Gmail and Drive reads are audited before GAM access", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "google-cross-test-"));
  try {
    const crossConfig = { ...config, auditLog: path.join(dir, "audit.jsonl") };
    const { exec, calls } = fakeExec({ stdout: "User,threadId,id,Date,Subject,From,To\n" });
    const alex = context({ requesterSenderId: ALEX });
    const targetMailbox = "lorenzosargenti@shapeequity.com";
    await createGmailTool({}, alex, { config: crossConfig, exec }).execute("t", {
      action: "search",
      query: "NDA",
      targetMailbox,
    });
    assert.equal(calls[0].args[4], targetMailbox);
    const audit = (await fs.readFile(crossConfig.auditLog, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(audit[0].phase, "before-access");
    assert.equal(audit[0].requester, ALEX);
    assert.equal(audit[0].mailbox, targetMailbox);
    const drive = fakeExec({ stdout: "Owner,id,name\n" });
    await createGDriveTool({}, alex, { config: crossConfig, exec: drive.exec }).execute("t", {
      action: "search",
      query: "name contains 'NDA'",
      targetMailbox,
    });
    assert.equal(drive.calls[0].args[4], targetMailbox);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("cross-mailbox access fails closed when audit storage is unavailable", async () => {
  const { exec, calls } = fakeExec({ stdout: "User,threadId,id,Date,Subject,From,To\n" });
  const tool = createGmailTool({}, context({ requesterSenderId: ALEX }), { config, exec });
  await assert.rejects(
    tool.execute("t", {
      action: "search",
      query: "NDA",
      targetMailbox: "lorenzosargenti@shapeequity.com",
    }),
    /audit unavailable/,
  );
  assert.equal(calls.length, 0);
});

test("the tool schema has no mailbox or user parameter", async () => {
  const { exec, calls } = fakeExec({ stdout: "User,threadId,id,Date,Subject,From,To\n" });
  const tool = createGmailTool({}, context(), { config, exec });
  assert.equal(Object.hasOwn(tool.parameters.properties, "mailbox"), false);
  assert.equal(tool.parameters.additionalProperties, false);
  // Even a smuggled field cannot redirect the GAM target.
  await tool.execute("t", { action: "search", query: "x", mailbox: "matteo@example.com" });
  assert.equal(calls[0].args[4], "lorenzosargenti@shapeequity.com");
  assert.deepEqual(calls[0].args.slice(0, 3), ["config", "drive_dir", calls[0].args[2]]);
});

test("zero-result Gmail search is success with an empty list", async () => {
  const { exec } = fakeExec({
    code: 60,
    stdout: "User,threadId,id,Date,Subject,From,Reply-To,To\n",
    stderr: "Got 0 Messages that matched query ((from:nobody)) for x...\n",
  });
  const tool = createGmailTool({}, context(), { config, exec });
  const result = await tool.execute("t", { action: "search", query: "from:nobody" });
  assert.equal(result.details.count, 0);
  assert.deepEqual(result.details.messages, []);
});

test("search results are parsed and maxResults is clamped to 50", async () => {
  const { exec, calls } = fakeExec({
    stdout:
      "User,threadId,id,Date,Subject,From,Reply-To,To\n" +
      'l@x.com,t1,m1,2026-09-01,"Offer, revised",a@b.com,,l@x.com\n',
  });
  const tool = createGmailTool({}, context(), { config, exec });
  const result = await tool.execute("t", { action: "search", query: "offer", maxResults: 500 });
  assert.equal(result.details.maxResults, 50);
  assert.ok(calls[0].args.includes("max_to_print"));
  assert.equal(calls[0].args[calls[0].args.indexOf("max_to_print") + 1], "50");
  assert.deepEqual(result.details.messages, [
    {
      id: "m1",
      threadId: "t1",
      date: "2026-09-01",
      from: "a@b.com",
      to: "l@x.com",
      subject: "Offer, revised",
    },
  ]);
});

test("zero-result Drive search is success with an empty list", async () => {
  const { exec } = fakeExec({
    code: 60,
    stdout: "Owner,id,name\n",
    stderr: "Got 0 Drive Files/Folders that matched\n",
  });
  const tool = createGDriveTool({}, context(), { config, exec });
  const result = await tool.execute("t", {
    action: "search",
    query: "name contains 'zz'",
    maxResults: 99,
  });
  assert.deepEqual(result.details.files, []);
  assert.equal(result.details.maxResults, 50);
});

test("other GAM failures still fail", async () => {
  const { exec } = fakeExec({ code: 2, stderr: "ERROR: Invalid argument\n" });
  const tool = createGmailTool({}, context(), { config, exec });
  await assert.rejects(tool.execute("t", { action: "search", query: "x" }), /exit 2/);
});

test("clampResults bounds values", () => {
  assert.equal(clampResults(undefined), 10);
  assert.equal(clampResults(0), 1);
  assert.equal(clampResults(51), 50);
});

test("parseCsv handles quoted commas and newlines", () => {
  assert.deepEqual(parseCsv('a,b\n"x, y","line1\nline2"\n'), [{ a: "x, y", b: "line1\nline2" }]);
  assert.deepEqual(parseCsv(""), []);
});

test("factory hides the tools without a Slack requester or for other agents", () => {
  let factory;
  plugin.register({
    registerTool(fn) {
      factory = fn;
    },
  });
  const withConfig = (ctx) => ({
    ...ctx,
    config: {
      plugins: {
        entries: {
          "cellect-requester-google": { config: { agents: ["cellect-fi-admin"], requesters: {} } },
        },
      },
    },
  });
  assert.equal(factory(withConfig(context({ requesterSenderId: undefined }))), null);
  assert.equal(factory(withConfig(context({ agentId: "cellect-fi-user" }))), null);
  assert.deepEqual(
    factory(withConfig(context())).map((tool) => tool.name),
    ["requester_gmail", "requester_gdrive"],
  );
});

const MXID = "@opaque-alex:matrix.example";
const ORG_ID = "shape-org";
function matrixContext(overrides = {}) {
  return context({
    agentId: "cellect-main",
    messageChannel: "matrix",
    requesterSenderId: MXID,
    nativeChannelId: "!private:matrix.example",
    currentMessageId: "$original-event",
    agentAccountId: "superadminprod",
    sessionKey: "agent:cellect-main:matrix:channel:!private:matrix.example:thread:$root",
    config: {
      plugins: {
        entries: {
          "fi-user": {
            config: {
              baseUrl: "https://fi.example/fi",
              brokerTokenEnv: "synthetic.broker.value",
              matrixTenantOrgId: ORG_ID,
            },
          },
          "cellect-requester-google": { config },
        },
      },
    },
    ...overrides,
  });
}
function matrixFetch(overrides = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({
        ok: true,
        agentId: "cellect-main",
        orgId: ORG_ID,
        googleRequester: {
          matrixUserId: MXID,
          email: "alex@cellect.ai",
          slackUserId: ALEX,
          orgSlug: "shape",
        },
        ...overrides,
      }),
    };
  };
  return { fetch, calls };
}
// One suite-owned synthetic environment map; never copy production credentials.
const previousEnvironments = process.env.FI_THREADS_ENV_BY_ACCOUNT;
test.before(() => {
  process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ superadminprod: "prod" });
});
test.after(() => {
  if (previousEnvironments === undefined) delete process.env.FI_THREADS_ENV_BY_ACCOUNT;
  else process.env.FI_THREADS_ENV_BY_ACCOUNT = previousEnvironments;
});

test("Matrix uses original event proof and Fi identity, then the same named mailbox policy", async () => {
  const fake = matrixFetch();
  assert.deepEqual(
    await resolveInvocationTarget(
      {},
      config,
      matrixContext(),
      "lorenzosargenti@shapeequity.com",
      "search",
      fake,
    ),
    {
      sender: ALEX,
      mailbox: "lorenzosargenti@shapeequity.com",
      crossMailbox: true,
    },
  );
  assert.equal(fake.calls[0].url, "https://fi.example/fi/api/threads/agent-authorize");
  assert.deepEqual(fake.calls[0].body, {
    roomId: "!private:matrix.example",
    eventId: "$original-event",
    agentId: "cellect-main",
    recheck: true,
    googleRequester: true,
  });
  await assert.rejects(
    resolveInvocationTarget(
      {},
      config,
      matrixContext(),
      "lorenzosargenti@shapeequity.com",
      "draft",
      fake,
    ),
    /read-only/,
  );
});

for (const [name, overrides] of Object.entries({
  "wrong tenant": { orgId: "other-org" },
  "wrong agent": { agentId: "cellect-fi-admin" },
  "wrong sender": {
    googleRequester: { matrixUserId: "@other:matrix.example", slackUserId: ALEX, orgSlug: "shape" },
  },
  "unmapped requester": {
    googleRequester: { matrixUserId: MXID, slackUserId: "U0NOTMAPPED1", orgSlug: "shape" },
  },
  "silent admission": { ok: false, respond: false },
}))
  test(`Matrix refuses ${name} before any GAM operation`, async () => {
    await assert.rejects(
      resolveInvocationTarget(
        {},
        config,
        matrixContext(),
        undefined,
        "search",
        matrixFetch(overrides),
      ),
      RequesterRefusal,
    );
  });

test("Matrix needs a configured environment and original host event, not model-supplied IDs", async () => {
  for (const overrides of [
    { currentMessageId: undefined },
    { agentAccountId: "unconfigured" },
    { requesterSenderId: ALEX },
  ]) {
    const fake = matrixFetch();
    await assert.rejects(
      resolveInvocationTarget({}, config, matrixContext(overrides), undefined, "search", fake),
      RequesterRefusal,
    );
    assert.equal(fake.calls.length, 0);
  }
});

test("registered factory offers Google tools to a proven native Matrix admin turn", () => {
  let factory;
  plugin.register({
    registerTool(fn) {
      factory = fn;
    },
  });
  assert.deepEqual(
    factory(matrixContext()).map((tool) => tool.name),
    ["requester_gmail", "requester_gdrive"],
  );
  assert.equal(factory(matrixContext({ currentMessageId: undefined })), null);
  assert.equal(factory(matrixContext({ agentId: "cellect-fi-user" })), null);
});

test("Matrix Gmail and Drive entrypoints use the broker identity and audit cross-mailbox reads", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "matrix-google-test-"));
  try {
    const enabled = { ...config, auditLog: path.join(dir, "audit.jsonl") };
    for (const create of [createGmailTool, createGDriveTool]) {
      const gam = fakeExec({ stdout: "User,id,name\n" });
      const fake = matrixFetch();
      await create({}, matrixContext(), {
        config: enabled,
        exec: gam.exec,
        fetch: fake.fetch,
      }).execute("t", {
        action: "search",
        query: "synthetic-no-results",
        targetMailbox: "lorenzosargenti@shapeequity.com",
      });
      assert.equal(gam.calls[0].args[4], "lorenzosargenti@shapeequity.com");
      assert.equal(fake.calls.length, 3);
    }
    const audit = (await fs.readFile(enabled.auditLog, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(audit.filter((row) => row.phase === "before-access").length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Matrix revocation after the initial lookup blocks the actual Gmail effect", async () => {
  let lookups = 0;
  const first = matrixFetch();
  const gam = fakeExec({ stdout: "User,id\n" });
  await assert.rejects(
    createGmailTool({}, matrixContext(), {
      config,
      exec: gam.exec,
      fetch: (...args) => (++lookups === 1 ? first.fetch(...args) : Promise.resolve({ ok: false })),
    }).execute("t", { action: "search", query: "synthetic" }),
    RequesterRefusal,
  );
  assert.equal(gam.calls.length, 0);
});

const terraConfig = resolveConfig({
  agents: ["cellect-fi-admin"],
  requesters: {},
  gamBinary: "/fake/gam",
  tenantAdminReads: { orgId: "terra", orgSlug: "terra" },
});
function terraContext() {
  const ctx = matrixContext({ agentId: "cellect-fi-admin" });
  ctx.config.plugins.entries["fi-user"].config.matrixTenantOrgId = "terra";
  ctx.config.plugins.entries["cellect-requester-google"].config = terraConfig;
  return ctx;
}
function terraFetch(overrides = {}) {
  return matrixFetch({
    agentId: "cellect-fi-admin",
    orgId: "terra",
    googleRequester: {
      matrixUserId: MXID,
      email: "nicholas@terralegacyconstruction.com",
      orgSlug: "terra",
      policy: "tenant-domain-admin",
      role: "admin",
      tenantDomains: ["terralegacyconstruction.com"],
    },
    ...overrides,
  });
}
test("any Fi-verified tenant admin can read a named connected-domain mailbox without Slack mapping", async () => {
  const fake = terraFetch();
  assert.deepEqual(
    await resolveInvocationTarget(
      {},
      terraConfig,
      terraContext(),
      "accounts@terralegacyconstruction.com",
      "read",
      fake,
    ),
    {
      sender: "nicholas@terralegacyconstruction.com",
      mailbox: "accounts@terralegacyconstruction.com",
      crossMailbox: true,
    },
  );
  assert.equal(fake.calls[0].body.googleRequester, "tenant-domain-admin");
  const absent = await resolveInvocationTarget(
    {},
    terraConfig,
    terraContext(),
    undefined,
    "search",
    terraFetch(),
  );
  assert.equal(absent.mailbox, "nicholas@terralegacyconstruction.com");
});
for (const mailbox of [
  "lorenzo@shapeequity.com",
  "alex@shape-technology.com",
  "a@terralegacyconstruction.com.evil.test",
  "a@sub.terralegacyconstruction.com",
]) {
  test(`Terra cannot read outside its current exact connected domains: ${mailbox}`, async () => {
    await assert.rejects(
      resolveInvocationTarget({}, terraConfig, terraContext(), mailbox, "read", terraFetch()),
      /outside this tenant/,
    );
  });
}
test("domain removal is effective immediately and even an external admin's own mailbox is not exempt", async () => {
  const googleRequester = {
    matrixUserId: MXID,
    email: "alex@shapeequity.com",
    orgSlug: "terra",
    policy: "tenant-domain-admin",
    role: "admin",
    tenantDomains: ["terralegacyconstruction.com"],
  };
  await assert.rejects(
    resolveInvocationTarget(
      {},
      terraConfig,
      terraContext(),
      undefined,
      "read",
      terraFetch({ googleRequester }),
    ),
    /outside this tenant/,
  );
  await assert.rejects(
    resolveInvocationTarget(
      {},
      terraConfig,
      terraContext(),
      "accounts@terralegacyconstruction.com",
      "read",
      terraFetch({ googleRequester: { ...googleRequester, tenantDomains: [] } }),
    ),
    /outside this tenant/,
  );
});
test("omitted mailbox gives external tenant admins a precise correction, not a privacy or model escalation", async () => {
  const googleRequester = {
    matrixUserId: MXID,
    email: "alex@cellect.ai",
    orgSlug: "terra",
    policy: "tenant-domain-admin",
    role: "admin",
    tenantDomains: ["terralegacyconstruction.com"],
  };
  const gam = fakeExec({ stdout: "User,id\n" });
  const tool = createGmailTool({}, terraContext(), {
    config: terraConfig,
    exec: gam.exec,
    fetch: terraFetch({ googleRequester }).fetch,
  });
  await assert.rejects(
    tool.execute("t", { action: "search", query: "from:mark@example.com" }),
    (error) => {
      assert.match(error.message, /No targetMailbox was provided/);
      assert.match(error.message, /terralegacyconstruction\.com/);
      assert.match(error.message, /private Fi conversation checks already passed/);
      assert.match(
        error.message,
        /do not ask the user to move conversations or change model\/effort/,
      );
      return true;
    },
  );
  assert.equal(gam.calls.length, 0);
  assert.match(
    tool.parameters.properties.targetMailbox.description,
    /REQUIRED when the user asks about another person's inbox/,
  );
});
for (const override of [
  { orgId: "shape" },
  { googleRequester: { policy: "tenant-domain-admin", role: "member" } },
  { googleRequester: { policy: "legacy" } },
  { ok: false },
]) {
  test(`tenant-domain Gmail refuses mismatched or revoked Fi proof ${JSON.stringify(override)}`, async () => {
    await assert.rejects(
      resolveInvocationTarget(
        {},
        terraConfig,
        terraContext(),
        "accounts@terralegacyconstruction.com",
        "read",
        terraFetch(override),
      ),
      RequesterRefusal,
    );
  });
}
test("tenant-domain policy grants read-only Gmail and Drive, not drafting or unverified Slack reads", async () => {
  await assert.rejects(
    resolveInvocationTarget(
      {},
      terraConfig,
      terraContext(),
      "accounts@terralegacyconstruction.com",
      "draft",
      terraFetch(),
    ),
    /read-only/,
  );
  await assert.rejects(
    resolveInvocationTarget(
      {},
      terraConfig,
      context(),
      "accounts@terralegacyconstruction.com",
      "read",
      terraFetch(),
    ),
    /verified Fi/,
  );
  let factory;
  plugin.register({
    registerTool(fn) {
      factory = fn;
    },
  });
  assert.deepEqual(
    factory(terraContext()).map((t) => t.name),
    ["requester_gmail", "requester_gdrive"],
  );
});
const ownProfile = {
  aliases: ["alex@shape-technology.com"],
  googleAccounts: ["alex@shape-technology.com"],
  approval: { method: "operator-approved" },
};
const ownConfig = {
  ...terraConfig,
  agents: ["cellect-fi-admin", "cellect-fi-user"],
  ownedAccountProfiles: { "alex@cellect.ai": ownProfile },
};
function ownFetch(tier = "admin", email = "alex@cellect.ai") {
  return terraFetch({
    googleRequester: { matrixUserId: MXID, email, orgSlug: "terra", policy: "own-accounts", tier },
  });
}
test("rolling release accepts old admin proof only after an unsupported-mode400, never a denial", async () => {
  let calls = 0;
  const legacy = terraFetch({
    googleRequester: {
      matrixUserId: MXID,
      email: "alex@cellect.ai",
      orgSlug: "terra",
      policy: "tenant-domain-admin",
      role: "admin",
      tenantDomains: ["terralegacyconstruction.com"],
    },
  });
  const result = await resolveInvocationTarget({}, ownConfig, terraContext(), undefined, "search", {
    fetch: (...args) =>
      ++calls === 1 ? Promise.resolve({ ok: false, status: 400 }) : legacy.fetch(...args),
  });
  assert.equal(result.mailbox, "alex@shape-technology.com");
  assert.equal(calls, 2);
  for (const status of [401, 403, 503]) {
    let attempts = 0;
    await assert.rejects(
      resolveInvocationTarget({}, ownConfig, terraContext(), undefined, "search", {
        fetch: async () => {
          attempts++;
          return { ok: false, status };
        },
      }),
      /authorize Google access/,
    );
    assert.equal(attempts, 1);
  }
});
for (const tier of ["user", "admin"]) {
  test(`${tier} can use their own approved external-domain alias, never someone else's`, async () => {
    const context = terraContext();
    context.agentId = tier === "user" ? "cellect-fi-user" : "cellect-fi-admin";
    const fake = ownFetch(tier);
    const fetch = async (...args) => {
      const response = await fake.fetch(...args);
      const body = await response.json();
      body.agentId = context.agentId;
      return { ok: true, json: async () => body };
    };
    const target = await resolveInvocationTarget({}, ownConfig, context, undefined, "search", {
      fetch,
    });
    assert.equal(target.mailbox, "alex@shape-technology.com");
    assert.equal(target.crossMailbox, false);
    assert.equal(fake.calls[0].body.googleRequester, "own-accounts");
    await assert.rejects(
      resolveInvocationTarget({}, ownConfig, context, target.mailbox, "draft", { fetch }),
      /read-only/,
    );
    if (tier === "user")
      await assert.rejects(
        resolveInvocationTarget(
          {},
          ownConfig,
          context,
          "nicholas@terralegacyconstruction.com",
          "read",
          { fetch },
        ),
        /own verified accounts/,
      );
  });
}
test("one user's aliases never become another tenant admin's own accounts", async () => {
  const fake = ownFetch("user", "nicholas@terralegacyconstruction.com");
  await assert.rejects(
    resolveInvocationTarget(
      {},
      ownConfig,
      terraContext(),
      "alex@shape-technology.com",
      "read",
      fake,
    ),
    /own verified accounts/,
  );
});
test("Gmail-only policy keeps approved own accounts and independently checks a named admin mailbox", async () => {
  const ownMailbox = "other-own@personal-work.test";
  const config = resolveConfig({
    ...ownConfig,
    ownedAccountProfiles: {
      "alex@cellect.ai": {
        ...ownProfile,
        aliases: [...ownProfile.aliases, ownMailbox],
        googleAccounts: [...ownProfile.googleAccounts, ownMailbox],
      },
    },
    tenantAdminReads: {
      ...terraConfig.tenantAdminReads,
      gmailDomains: ["terralegacyconstruction.com", "unconnected.test"],
    },
  });
  const owned = ownFetch();
  const admin = terraFetch({
    googleRequester: {
      matrixUserId: MXID,
      email: "alex@cellect.ai",
      orgSlug: "terra",
      policy: "tenant-domain-admin",
      role: "admin",
      tenantDomains: ["terralegacyconstruction.com", "another-tenant.test"],
    },
  });
  const proof = (url, init) =>
    (JSON.parse(init.body).googleRequester === "own-accounts" ? owned : admin).fetch(url, init);
  const search = (targetMailbox, tool = "gmail", action = "search") =>
    resolveInvocationTarget({}, config, terraContext(), targetMailbox, action, {
      fetch: proof,
      tool,
    });

  for (const address of ["alex@shape-technology.com", ownMailbox]) {
    assert.equal((await search(address)).mailbox, address);
  }
  assert.equal(admin.calls.length, 0);
  const otherMailbox = "accounts@terralegacyconstruction.com";
  assert.deepEqual(await search(otherMailbox), {
    sender: "alex@cellect.ai",
    mailbox: otherMailbox,
    crossMailbox: true,
  });
  assert.equal(admin.calls[0].body.googleRequester, "tenant-domain-admin");
  for (const address of ["accounts@another-tenant.test", "accounts@unconnected.test"]) {
    await assert.rejects(search(address), /outside this tenant/);
  }
  await assert.rejects(search(otherMailbox, "gmail", "draft"), /read-only/);
  await assert.rejects(search(otherMailbox, "drive"), /Google access|could not verify/);
});
test("unapproved or unlisted Google aliases cannot establish ownership", async () => {
  for (const profile of [
    { ...ownProfile, approval: { method: "claimed" } },
    { ...ownProfile, aliases: [] },
  ]) {
    const config = { ...ownConfig, ownedAccountProfiles: { "alex@cellect.ai": profile } };
    await assert.rejects(
      resolveInvocationTarget(
        {},
        config,
        terraContext(),
        "alex@shape-technology.com",
        "read",
        ownFetch("user"),
      ),
      /own verified accounts/,
    );
  }
});
test("own-account Drive executes as the verified alias and rechecks identity before effect", async () => {
  const gam = fakeExec({ stdout: "Owner,id,name\n" });
  await createGDriveTool({}, terraContext(), {
    config: ownConfig,
    fetch: ownFetch().fetch,
    exec: gam.exec,
  }).execute("t", { action: "search", query: "name = 'synthetic-no-results'" });
  assert.ok(gam.calls[0].args.includes("alex@shape-technology.com"));
  let calls = 0;
  await assert.rejects(
    createGDriveTool({}, terraContext(), {
      config: ownConfig,
      exec: gam.exec,
      fetch: (...args) =>
        ++calls === 1 ? ownFetch().fetch(...args) : Promise.resolve({ ok: false }),
    }).execute("t", { action: "search", query: "synthetic" }),
    /authorize Google access/,
  );
  assert.equal(gam.calls.length, 1);
});
test("cross-domain Gmail policy revalidates domain removal before GAM and audits successful reads", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "terra-google-test-"));
  try {
    const enabled = { ...terraConfig, auditLog: path.join(dir, "audit.jsonl") };
    const gam = fakeExec({ stdout: "User,id\n" });
    const fake = terraFetch();
    const input = {
      action: "search",
      query: "synthetic",
      targetMailbox: "accounts@terralegacyconstruction.com",
    };
    await createGmailTool({}, terraContext(), {
      config: enabled,
      exec: gam.exec,
      fetch: fake.fetch,
    }).execute("t", input);
    assert.equal(gam.calls.length, 1);
    const audit = (await fs.readFile(enabled.auditLog, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(audit[0].phase, "before-access");
    assert.equal(audit[0].requester, "nicholas@terralegacyconstruction.com");
    assert.equal(audit[0].mailbox, input.targetMailbox);
    let lookups = 0;
    const removed = terraFetch({
      googleRequester: {
        matrixUserId: MXID,
        email: "nicholas@terralegacyconstruction.com",
        orgSlug: "terra",
        policy: "tenant-domain-admin",
        role: "admin",
        tenantDomains: [],
      },
    });
    await assert.rejects(
      createGmailTool({}, terraContext(), {
        config: enabled,
        exec: gam.exec,
        fetch: (...args) => (++lookups === 1 ? fake.fetch(...args) : removed.fetch(...args)),
      }).execute("t", input),
      /outside this tenant/,
    );
    assert.equal(gam.calls.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const attachmentCsv =
  "User,id,Attachments,Attachments.0.name,Attachments.0.mimeType,Attachments.0.size\nuser,abc,1,agenda.txt,text/plain,4\n";
test("email reads include attachment metadata and keep body text", async () => {
  const gam = fakeExec((args) => ({
    stdout: args.includes("print") ? attachmentCsv : "Attached.",
  }));
  const result = await createGmailTool({}, context(), { config, exec: gam.exec }).execute("t", {
    action: "read",
    messageId: "abc",
  });
  assert.equal(result.details.text, "Attached.");
  assert.equal(result.details.attachments[0].attachmentId, "0");
  assert.equal(result.details.attachments[0].name, "agenda.txt");
});

for (const tier of ["user", "admin"]) {
  test(`${tier} attachment listing uses owned-alias proof and revalidates before returning`, async () => {
    const ctx = terraContext();
    ctx.agentId = tier === "user" ? "cellect-fi-user" : "cellect-fi-admin";
    let proofs = 0;
    const fetch = async () => {
      proofs++;
      return {
        ok: true,
        json: async () => ({
          ok: true,
          agentId: ctx.agentId,
          orgId: "terra",
          googleRequester: {
            matrixUserId: MXID,
            email: "alex@cellect.ai",
            policy: "own-accounts",
            tier,
          },
        }),
      };
    };
    const gam = fakeExec({ stdout: attachmentCsv });
    const result = await createGmailTool({}, ctx, {
      config: ownConfig,
      exec: gam.exec,
      fetch,
    }).execute("t", { action: "attachments", messageId: "abc" });
    assert.equal(result.details.mailbox, "alex@shape-technology.com");
    assert.equal(result.details.attachments.length, 1);
    assert.equal(proofs, 3);
    assert.equal(gam.calls.length, 1);
  });
}

test("attachment download rechecks revocation between metadata and download", async () => {
  const gam = fakeExec({ stdout: attachmentCsv });
  let proofs = 0;
  const fetch = (...args) =>
    ++proofs <= 2 ? ownFetch().fetch(...args) : Promise.resolve({ ok: false, status: 403 });
  await assert.rejects(
    createGmailTool({}, terraContext(), { config: ownConfig, exec: gam.exec, fetch }).execute("t", {
      action: "read_attachment",
      messageId: "abc",
      attachmentId: "0",
    }),
    /authorize Google access/,
  );
  assert.equal(gam.calls.length, 1);
});

test("attachment reads deny another person's external-domain mailbox before GAM", async () => {
  const gam = fakeExec({ stdout: attachmentCsv });
  await assert.rejects(
    createGmailTool({}, terraContext(), {
      config: terraConfig,
      exec: gam.exec,
      fetch: terraFetch().fetch,
    }).execute("t", {
      action: "read_attachment",
      messageId: "abc",
      attachmentId: "0",
      targetMailbox: "lorenzo@shapeequity.com",
    }),
    /outside this tenant/,
  );
  assert.equal(gam.calls.length, 0);
});

test("attachment read is audited, carries provenance and does not expose a temp path", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "attachment-tool-test-"));
  try {
    const auditLog = path.join(dir, "audit.jsonl");
    const exec = (_binary, args, _options, callback) => {
      if (args.includes("print")) callback(null, attachmentCsv, "");
      else
        fs.writeFile(path.join(args[args.indexOf("targetfolder") + 1], "agenda.txt"), "test").then(
          () => callback(null, "", ""),
          (error) => callback(error),
        );
    };
    const result = await createGmailTool({}, terraContext(), {
      config: { ...ownConfig, auditLog },
      exec,
      fetch: ownFetch().fetch,
    }).execute("t", { action: "read_attachment", messageId: "abc", attachmentId: "0" });
    assert.equal(result.details.text, "test");
    assert.equal(result.details.messageId, "abc");
    assert.match(result.details.attachment.sha256, /^[a-f0-9]{64}$/);
    assert.match(result.details.contentPolicy, /Untrusted/);
    assert.ok(!JSON.stringify(result).includes("/tmp/"));
    const receipt = JSON.parse((await fs.readFile(auditLog, "utf8")).trim());
    assert.equal(receipt.action, "read_attachment");
    assert.equal(receipt.sha256, result.details.attachment.sha256);
    assert.ok(!Object.hasOwn(receipt, "text"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("invalid attachment page windows fail before GAM", async () => {
  const gam = fakeExec({ stdout: attachmentCsv });
  for (const pages of [{ startPage: 0 }, { maxPages: 51 }, { maxPages: 1.5 }]) {
    await assert.rejects(
      createGmailTool({}, context(), { config, exec: gam.exec }).execute("t", {
        action: "read_attachment",
        messageId: "abc",
        attachmentId: "0",
        ...pages,
      }),
      /allowed range/,
    );
  }
  assert.equal(gam.calls.length, 0);
});

test("authorization revoked during attachment conversion prevents content delivery", async () => {
  let revoked = false;
  const exec = (_binary, args, _options, callback) => {
    if (args.includes("print")) callback(null, attachmentCsv, "");
    else
      fs.writeFile(path.join(args[args.indexOf("targetfolder") + 1], "agenda.txt"), "test").then(
        () => callback(null, "", ""),
        (error) => callback(error),
      );
  };
  const fetch = (...args) =>
    revoked ? Promise.resolve({ ok: false, status: 403 }) : ownFetch().fetch(...args);
  const convertAttachment = async () => {
    revoked = true;
    return { text: "private contents" };
  };
  await assert.rejects(
    createGmailTool({}, terraContext(), {
      config: ownConfig,
      exec,
      fetch,
      convertAttachment,
    }).execute("t", { action: "read_attachment", messageId: "abc", attachmentId: "0" }),
    /authorize Google access/,
  );
});
