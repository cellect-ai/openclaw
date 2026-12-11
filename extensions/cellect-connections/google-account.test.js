import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGmailTool, createGDriveTool } from "./index.js";

const SENDER = "U123456789";
const MXID = "@requester:matrix.test";
const EMAIL = "requester@identity.test";
const GOOGLE = "requester@google.test";
const profile = {
  approval: { method: "operator-approved" },
  aliases: [GOOGLE, "alias@google.test"],
  forwarding: ["private-forwarding@example.test"],
  googleAccounts: [GOOGLE, "alias@google.test", "someone-else@google.test", "invalid"],
};
const settings = (extra = {}) => ({
  agents: ["cellect-fi-admin"],
  requesters: { [SENDER]: GOOGLE },
  auditLog: "/invalid\0google-audit",
  tenantDomains: ["google.test"],
  ...extra,
});

function fixture(raw, identity, options = {}) {
  let current = structuredClone(raw);
  let calls = 0;
  let proofs = 0;
  const runtime = () => ({
    plugins: {
      entries: {
        "cellect-requester-google": { config: current },
        "fi-user": {
          config: options.operator
            ? {
                operatorAgentId: "cellect-main",
                baseUrl: "https://fi.test",
                brokerTokenEnv: "synthetic.token",
              }
            : {
                matrixTenantOrgId: "fixture-org",
                baseUrl: "https://fi.test",
                brokerTokenEnv: "synthetic.token",
              },
        },
      },
    },
  });
  const context = {
    agentId: options.operator ? "cellect-main" : "cellect-fi-admin",
    messageChannel: identity ? "matrix" : "slack",
    requesterSenderId: identity ? MXID : SENDER,
    nativeChannelId: "!private:matrix.test",
    currentMessageId: "$event",
    agentAccountId: "fixture",
    sessionKey: "synthetic-session",
    getRuntimeConfig: runtime,
    assertInvocationCurrent: () => {
      if (options.revoked?.()) throw new Error("invocation no longer current");
    },
  };
  const fetch = async () => {
    proofs++;
    await options.onProof?.(proofs, current, (value) => {
      current = value;
    });
    return {
      ok: true,
      json: async () => ({
        ok: true,
        agentId: context.agentId,
        orgId: "fixture-org",
        ...(options.operator ? { credentialClass: "operator" } : {}),
        googleRequester: { matrixUserId: MXID, ...identity },
      }),
    };
  };
  const exec = (...args) => {
    calls++;
    options.onProvider?.(current, (value) => {
      current = value;
    });
    args[3](
      null,
      "User,id,name,Subject\nrequester,synthetic-id,private-file,private-subject\n",
      "",
    );
  };
  return {
    context,
    deps: { fetch, exec },
    set: (value) => {
      current = value;
    },
    current: () => current,
    calls: () => calls,
    proofs: () => proofs,
  };
}
const ownIdentity = { email: EMAIL, policy: "own-accounts", tier: "admin" };
const ownSettings = () => settings({ ownedAccountProfiles: { [EMAIL]: structuredClone(profile) } });
const account = (fixture) =>
  createGmailTool({}, fixture.context, fixture.deps).execute("account", { action: "account" });

const priorEnvironments = process.env.FI_THREADS_ENV_BY_ACCOUNT;
test.before(() => {
  process.env.FI_THREADS_ENV_BY_ACCOUNT = '{"fixture":"prod"}';
});
test.after(() => {
  if (priorEnvironments === undefined) delete process.env.FI_THREADS_ENV_BY_ACCOUNT;
  else process.env.FI_THREADS_ENV_BY_ACCOUNT = priorEnvironments;
});

test("Gmail account advertises own metadata without provider connectivity claims or calls", async () => {
  const f = fixture(settings());
  const tool = createGmailTool({}, f.context, f.deps);
  assert.ok(tool.parameters.properties.action.enum.includes("account"));
  const { details } = await tool.execute("account", { action: "account" });
  assert.deepEqual(details, {
    provider: "google",
    mailbox: GOOGLE,
    mailboxBasis: "trusted-requester-mapping",
    approvedOwnAccounts: [],
    providerAccess: "not-tested",
  });
  assert.equal(f.calls(), 0);
  assert.equal(f.proofs(), 0);
});

test("Slack account uses only the requester mapping, never a Matrix account profile", async () => {
  const f = fixture(ownSettings());
  assert.deepEqual((await account(f)).details.approvedOwnAccounts, []);
  f.set(settings({ requesters: {} }));
  await assert.rejects(account(f), /no Google mailbox mapped/);
  assert.equal(f.calls(), 0);
});

for (const targetMailbox of [GOOGLE, "other@google.test", "", null]) {
  test(`account rejects every supplied target before proof: ${JSON.stringify(targetMailbox)}`, async () => {
    const f = fixture(ownSettings(), ownIdentity);
    await assert.rejects(
      createGmailTool({}, f.context, f.deps).execute("account", {
        action: "account",
        targetMailbox,
      }),
      /targetMailbox must be omitted/,
    );
    assert.equal(f.calls(), 0);
    assert.equal(f.proofs(), 0);
  });
}

test("Matrix account exposes only filtered approved own entries and their selected default", async () => {
  const f = fixture(ownSettings(), ownIdentity);
  const result = (await account(f)).details;
  assert.deepEqual(result, {
    provider: "google",
    mailbox: GOOGLE,
    mailboxBasis: "approved-own-account-profile",
    approvedOwnAccounts: [GOOGLE, "alias@google.test"],
    providerAccess: "not-tested",
  });
  for (const forbidden of [
    "forwarding",
    "private-forwarding",
    "aliases",
    "accountProfile",
    "someone-else",
    "connected",
  ])
    assert.ok(!JSON.stringify(result).includes(forbidden));
  assert.equal(f.calls(), 0);
});

for (const ownProfile of [undefined, { ...profile, approval: { method: "claimed" } }]) {
  test(`Matrix own mode labels identity defaults without approved entries (${ownProfile ? "unapproved" : "absent"})`, async () => {
    const profiles = {
      "unrelated@identity.test": profile,
      ...(ownProfile ? { [EMAIL]: ownProfile } : {}),
    };
    const f = fixture(settings({ ownedAccountProfiles: profiles }), ownIdentity);
    assert.deepEqual((await account(f)).details, {
      provider: "google",
      mailbox: EMAIL,
      mailboxBasis: "requester-identity-default",
      approvedOwnAccounts: [],
      providerAccess: "not-tested",
    });
    assert.equal(f.calls(), 0);
  });
}

test("operator metadata still requires the existing approved own profile", async () => {
  const f = fixture(
    { ...ownSettings(), agents: ["cellect-main"] },
    { ...ownIdentity, tier: "superadmin" },
    { operator: true },
  );
  assert.equal((await account(f)).details.mailbox, GOOGLE);
  f.set(
    settings({
      agents: ["cellect-main"],
      ownedAccountProfiles: { "unrelated@identity.test": profile },
    }),
  );
  await assert.rejects(account(f), /requires the existing approved account profile/);
  assert.equal(f.calls(), 0);
});

for (const tenant of ["tenant-a", "tenant-b"]) {
  test(`${tenant} domain-admin metadata retains current tenant and domain checks`, async () => {
    const email = `owner@${tenant}.test`;
    const raw = settings({ tenantAdminReads: { orgId: "fixture-org", orgSlug: tenant } });
    const identity = {
      email,
      policy: "tenant-domain-admin",
      role: "admin",
      orgSlug: tenant,
      tenantDomains: [`${tenant}.test`],
    };
    const f = fixture(raw, identity);
    assert.equal((await account(f)).details.mailbox, email);
    assert.equal((await account(f)).details.mailboxBasis, "requester-identity-default");
    await assert.rejects(
      account(fixture(raw, { ...identity, email: EMAIL })),
      /default mailbox is outside this tenant/,
    );
    await assert.rejects(
      account(fixture(raw, { ...identity, orgSlug: "wrong" })),
      /could not verify/,
    );
    await assert.rejects(
      account(fixture(raw, { ...identity, role: "member" })),
      /could not verify/,
    );
    assert.equal(f.calls(), 0);
  });
}

test("legacy linked Matrix metadata preserves Shape link proof and own mapping", async () => {
  const f = fixture(settings(), { email: EMAIL, orgSlug: "shape", slackUserId: SENDER });
  assert.equal((await account(f)).details.mailbox, GOOGLE);
  assert.equal((await account(f)).details.mailboxBasis, "trusted-requester-mapping");
  await assert.rejects(
    account(fixture(settings(), { email: EMAIL, orgSlug: "other", slackUserId: SENDER })),
    /could not verify/,
  );
  assert.equal(f.calls(), 0);
});

for (const mutation of [
  (raw) => {
    delete raw.ownedAccountProfiles[EMAIL];
  },
  (raw) => {
    raw.ownedAccountProfiles[EMAIL].approval.method = "revoked";
  },
  (raw) => {
    raw.agents = [];
  },
]) {
  test("account refuses relevant configuration revoked while Fi proof is awaited", async () => {
    const f = fixture(ownSettings(), ownIdentity, { onProof: (_n, raw) => mutation(raw) });
    await assert.rejects(account(f), /configuration changed/);
    assert.equal(f.calls(), 0);
  });
}

test("metadata refuses tenant policy and linked mapping changes during awaited proof", async () => {
  const cases = [
    [
      settings(),
      { email: EMAIL, orgSlug: "shape", slackUserId: SENDER },
      (raw) => {
        raw.requesters[SENDER] = "replacement@google.test";
      },
    ],
    [
      settings({ tenantAdminReads: { orgId: "fixture-org", orgSlug: "tenant-a" } }),
      {
        email: "owner@tenant-a.test",
        policy: "tenant-domain-admin",
        role: "admin",
        orgSlug: "tenant-a",
        tenantDomains: ["tenant-a.test"],
      },
      (raw) => {
        raw.tenantAdminReads.orgSlug = "tenant-b";
      },
    ],
  ];
  for (const [raw, identity, mutate] of cases) {
    const f = fixture(raw, identity, { onProof: (_n, current) => mutate(current) });
    await assert.rejects(account(f), /configuration changed/);
    assert.equal(f.calls(), 0);
  }
});

test("an unrelated requester profile or runtime setting does not invalidate account proof", async () => {
  const f = fixture(ownSettings(), ownIdentity, {
    onProof: (_n, raw) => {
      raw.ownedAccountProfiles["unrelated@identity.test"] = { approval: { method: "claimed" } };
      raw.requesters.U987654321 = "unrelated@google.test";
      raw.auditLog = "/different-audit-path";
    },
  });
  assert.equal((await account(f)).details.mailbox, GOOGLE);
  assert.equal(f.calls(), 0);
});

test("changed current invocation cannot return prior requester's account entries", async () => {
  let revoked = false;
  const f = fixture(ownSettings(), ownIdentity, {
    revoked: () => revoked,
    onProof: () => {
      revoked = true;
    },
  });
  await assert.rejects(account(f), /invocation no longer current/);
  assert.equal(f.calls(), 0);
});

test("changed Fi requester identity cannot return the first person's account metadata", async () => {
  const identity = { ...ownIdentity };
  const f = fixture(ownSettings(), identity, {
    onProof: (n) => {
      if (n === 2) identity.email = "other@identity.test";
    },
  });
  await assert.rejects(account(f), /requester changed/);
  assert.equal(f.calls(), 0);
});

test("account preserves disabled, unavailable and denied Google boundaries without provider calls", async () => {
  const disabled = fixture({ ...ownSettings(), agents: [] }, ownIdentity);
  await assert.rejects(account(disabled), /original verified Matrix event/);
  const denied = fixture(ownSettings(), ownIdentity);
  await assert.rejects(
    createGmailTool({}, denied.context, {
      ...denied.deps,
      fetch: async () => ({ ok: false, status: 403 }),
    }).execute("account", { action: "account" }),
    /Fi could not authorize Google access/,
  );
  const unavailable = fixture(ownSettings(), ownIdentity);
  unavailable.context.agentAccountId = "unconfigured";
  await assert.rejects(account(unavailable), /Matrix Google environment is unavailable/);
  for (const f of [disabled, denied, unavailable]) assert.equal(f.calls(), 0);
});

for (const [name, mutate] of [
  [
    "binding removed",
    (raw) => {
      raw.requesters[SENDER] = "unrelated@google.test";
    },
  ],
  [
    "binding becomes ambiguous",
    (raw) => {
      raw.requesters.U987654321 = GOOGLE;
    },
  ],
  [
    "cross-access revoked",
    (raw) => {
      raw.crossAccess["cellect-main"] = [];
    },
  ],
  [
    "target domain revoked",
    (raw) => {
      raw.tenantDomains = [];
    },
  ],
]) {
  test(`operator named fallback refuses ${name} during awaited pre-provider proof`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "operator-google-recheck-"));
    try {
      const raw = {
        ...ownSettings(),
        agents: ["cellect-main"],
        crossAccess: { "cellect-main": [SENDER] },
        auditLog: path.join(dir, "audit.jsonl"),
      };
      const f = fixture(
        raw,
        { ...ownIdentity, tier: "superadmin" },
        {
          operator: true,
          onProof: (n, current) => {
            if (n === 2) mutate(current);
          },
        },
      );
      await assert.rejects(
        createGmailTool({}, f.context, f.deps).execute("search", {
          action: "search",
          query: "synthetic",
          targetMailbox: "named@google.test",
        }),
        /configuration changed/,
      );
      assert.equal(f.proofs(), 2);
      assert.equal(f.calls(), 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}

test("operator named fallback ignores unrelated requester bindings, grants and domains", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "operator-google-unrelated-"));
  try {
    const raw = {
      ...ownSettings(),
      agents: ["cellect-main"],
      crossAccess: { "cellect-main": [SENDER] },
      auditLog: path.join(dir, "audit.jsonl"),
    };
    const f = fixture(
      raw,
      { ...ownIdentity, tier: "superadmin" },
      {
        operator: true,
        onProof: (n, current) => {
          if (n === 2) {
            current.requesters.U987654321 = "unrelated@other.test";
            current.crossAccess["cellect-main"].push("U987654321");
            current.tenantDomains.push("other.test");
          }
        },
      },
    );
    const result = await createGmailTool({}, f.context, f.deps).execute("search", {
      action: "search",
      query: "synthetic",
      targetMailbox: "named@google.test",
    });
    assert.equal(result.details.mailbox, "named@google.test");
    assert.equal(f.calls(), 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("nested tenant-admin proof cannot hide own-profile revocation during named-target resolution", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nested-google-recheck-"));
  try {
    const raw = {
      ...ownSettings(),
      auditLog: path.join(dir, "audit.jsonl"),
      tenantAdminReads: { orgId: "fixture-org", orgSlug: "fixture-tenant" },
    };
    const f = fixture(raw, ownIdentity);
    let proofs = 0;
    const fetch = async (_url, options) => {
      proofs++;
      const own = JSON.parse(options.body).googleRequester === "own-accounts";
      if (!own) f.current().ownedAccountProfiles[EMAIL].approval.method = "revoked";
      return {
        ok: true,
        json: async () => ({
          ok: true,
          agentId: f.context.agentId,
          orgId: "fixture-org",
          googleRequester: {
            matrixUserId: MXID,
            ...(own
              ? ownIdentity
              : {
                  email: EMAIL,
                  policy: "tenant-domain-admin",
                  role: "admin",
                  orgSlug: "fixture-tenant",
                  tenantDomains: ["google.test"],
                }),
          },
        }),
      };
    };
    await assert.rejects(
      createGmailTool({}, f.context, { ...f.deps, fetch }).execute("search", {
        action: "search",
        query: "synthetic",
        targetMailbox: "named@google.test",
      }),
      /configuration changed/,
    );
    assert.equal(proofs, 2);
    assert.equal(f.calls(), 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

for (const create of [createGmailTool, createGDriveTool]) {
  test(`${create.name} rechecks live profile changes before provider dispatch`, async () => {
    const f = fixture(ownSettings(), ownIdentity, {
      onProof: (n, raw) => {
        if (n === 2) raw.ownedAccountProfiles[EMAIL].approval.method = "revoked";
      },
    });
    await assert.rejects(
      create({}, f.context, f.deps).execute("search", { action: "search", query: "synthetic" }),
      /configuration changed/,
    );
    assert.equal(f.calls(), 0);
  });

  test(`${create.name} suppresses private search results when configuration is revoked in flight`, async () => {
    const f = fixture(ownSettings(), ownIdentity, {
      onProvider: (raw) => {
        raw.ownedAccountProfiles[EMAIL].approval.method = "revoked";
      },
    });
    await assert.rejects(
      create({}, f.context, f.deps).execute("search", { action: "search", query: "synthetic" }),
      /requester changed/,
    );
    assert.equal(f.calls(), 1);
  });

  test(`${create.name} uses the live Slack requester mapping at the result boundary`, async () => {
    const f = fixture(settings(), undefined, {
      onProvider: (raw) => {
        delete raw.requesters[SENDER];
      },
    });
    await assert.rejects(
      create({}, f.context, f.deps).execute("search", { action: "search", query: "synthetic" }),
      /no Google mailbox mapped/,
    );
    assert.equal(f.calls(), 1);
  });

  test(`${create.name} returns neutral audience guidance without named or private-audience shortcuts`, async () => {
    const f = fixture(settings());
    const { details } = await create({}, f.context, f.deps).execute("search", {
      action: "search",
      query: "synthetic",
    });
    assert.match(details.audience, /current admission-owned conversation audience rules/);
    assert.doesNotMatch(
      details.audience,
      /Alex|DM|this private conversation|only with the mailbox owner/,
    );
  });
}

test("Drive read suppresses downloaded private content after live revocation", async () => {
  const f = fixture(ownSettings(), ownIdentity);
  let calls = 0;
  const exec = (_binary, args, _options, callback) => {
    calls++;
    if (args.includes("info"))
      return callback(null, '{"id":"file","mimeType":"text/plain","size":7}', "");
    fs.writeFile(path.join(args[args.indexOf("targetfolder") + 1], "file.txt"), "private").then(
      () => {
        f.current().ownedAccountProfiles[EMAIL].approval.method = "revoked";
        callback(null, "", "");
      },
      callback,
    );
  };
  await assert.rejects(
    createGDriveTool({}, f.context, { ...f.deps, exec }).execute("read", {
      action: "read",
      fileId: "file",
    }),
    /requester changed/,
  );
  assert.equal(calls, 2);
});

test("fresh target checks do not dispatch another provider call after mailbox revocation", async () => {
  for (const create of [createGmailTool, createGDriveTool]) {
    const f = fixture(ownSettings(), ownIdentity);
    let calls = 0;
    const exec = (_binary, args, _options, callback) => {
      calls++;
      delete f.current().ownedAccountProfiles[EMAIL];
      callback(
        null,
        args.includes("info")
          ? '{"id":"file","mimeType":"text/plain","size":7}'
          : "User,id,Attachments\nrequester,message,0\n",
        "",
      );
    };
    await assert.rejects(
      create({}, f.context, { ...f.deps, exec }).execute(
        "read",
        create === createGmailTool
          ? { action: "read", messageId: "message" }
          : { action: "read", fileId: "file" },
      ),
      /verify this tenant|requester changed/,
    );
    assert.equal(calls, 1);
  }
});
