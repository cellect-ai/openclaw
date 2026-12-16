import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { mock } from "node:test";
import plugin from "./index.js";
import { guardRequesterTool } from "./matrix-turn.js";
import {
  createRfiPrepareDraftTool,
  RfiPrepareDraftRefusal,
  rfiPrepareAdmitted,
  rfiRunClaimed,
} from "./rfi-prepare-draft.js";

const ATTESTATION = `fsa:job-1:${"A".repeat(43)}`;
const RFI_SESSION = "agent:cellect-fi-user:hook:fi-rfi:0123456789abcdef0123456789abcdef01234567";
const SHADOW_SESSION =
  "agent:cellect-fi-user:hook:fi-shadow:0123456789abcdef0123456789abcdef01234567";
const QUESTION = "Confirm exterior sheathing.";

function proposalIdentity(rfiId, reply) {
  return {
    status: "stored",
    rfiId,
    requestDigest: createHash("sha256")
      .update(JSON.stringify([reply.bodyText, [...reply.evidenceDocumentIds]]))
      .digest("hex"),
  };
}

function authorIdentity(rfiId, authors) {
  return {
    status: "stored",
    rfiId,
    requestDigest: createHash("sha256")
      .update(
        JSON.stringify(
          authors.map((author) => [author.role, author.name, author.evidenceDocumentId]),
        ),
      )
      .digest("hex"),
  };
}

process.env.RFI_FIXTURE_BROKER = "synthetic-broker-credential";
process.env.RFI_FIXTURE_STAGING_BROKER = "synthetic-staging-broker";
process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({
  fiuser: "prod",
  fiuserstaging: "staging",
});

function runtime({ personalMail, environment } = {}) {
  const fi = {
    baseUrl: "https://fi.test/fi",
    brokerTokenEnv: "RFI_FIXTURE_BROKER",
    matrixEnvironments: {
      staging: {
        baseUrl: "https://staging.fi.test/fi",
        brokerTokenEnv: "RFI_FIXTURE_STAGING_BROKER",
      },
    },
  };
  return {
    plugins: {
      entries: {
        "cellect-requester-google": {
          config: {
            agents: ["cellect-fi-admin", "cellect-fi-user"],
            requesters: { U0ACZDSC9SA: "owner@example.com" },
            ...(personalMail === undefined ? {} : { personalMail }),
            m365Mail: {
              agents: ["cellect-fi-user"],
              requesters: {},
              superadminOwners: [],
              crossMailboxDomains: [],
              auditLog: "/tmp/rfi-prepare-draft-audit.jsonl",
              connections: {},
            },
          },
        },
        "fi-user": {
          config: environment === "staging" ? { ...fi, baseUrl: "https://fi.test/fi" } : fi,
        },
      },
    },
  };
}

function rfiContext(config, overrides = {}) {
  return {
    agentId: "cellect-fi-user",
    agentAccountId: "fiuser",
    sessionKey: RFI_SESSION,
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

function issue() {
  return {
    issuer: "Precision New Construction",
    externalNumber: "12",
    question: QUESTION,
    strength: "explicit",
  };
}

function emptyPage(total = 0) {
  return { coverage: "complete", cursor: null, total };
}

test("an RFI session gets only rfi_prepare_draft even when an attestation would claim shadow mail", () => {
  const register = factory();
  const disabled = runtime({
    personalMail: {
      enabled: false,
      orgId: "org-1",
      environment: "prod",
      agentId: "cellect-fi-user",
      model: "p/m",
    },
  });
  for (const sessionKey of [RFI_SESSION, "hook:fi-rfi:abc"]) {
    const tools = register(rfiContext(disabled, { sessionKey }));
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["rfi_prepare_draft"],
    );
    assert.deepEqual(tools[0].parameters.properties.action.enum, [
      "read",
      "prepare",
      "prepare_page",
      "propose",
      "report",
    ]);
    const names = JSON.stringify(tools[0].parameters.properties);
    assert.equal(names.includes("connectionId"), false);
    assert.equal(names.includes("projectId"), false);
    assert.equal(names.includes("expectedGeneration"), false);
    assert.equal(names.includes("messageId"), false);
  }
  assert.equal(rfiRunClaimed(rfiContext(disabled)), true);
});

test("a shadow session still gets only the personal mail tool", () => {
  const register = factory();
  const enabled = runtime({
    personalMail: {
      enabled: true,
      orgId: "org-1",
      environment: "prod",
      agentId: "cellect-fi-user",
      model: "p/m",
    },
  });
  const tools = register({
    agentId: "cellect-fi-user",
    sessionKey: SHADOW_SESSION,
    hookRequesterAttestation: ATTESTATION,
    config: enabled,
  });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["m365_shadow_mail"],
  );
  assert.equal(
    rfiRunClaimed({ sessionKey: SHADOW_SESSION, hookRequesterAttestation: ATTESTATION }),
    false,
  );
});

test("a claimed RFI session that is not admitted returns null and does not fall through to Gmail", () => {
  const register = factory();
  const config = runtime();
  for (const overrides of [
    { hookRequesterAttestation: undefined },
    { hookRequesterAttestation: `fsa:job-1:${"A".repeat(42)}` },
    { agentId: "cellect-fi-admin", sessionKey: "agent:cellect-fi-admin:hook:fi-rfi:abc" },
    { requesterSenderId: "U0ACZDSC9SA", messageChannel: "slack" },
    { sessionKey: "agent:cellect-fi-user:slack:channel:c1:hook:fi-rfi:abc" },
    { sessionKey: "hook:fi-rfi:" },
  ]) {
    assert.equal(rfiRunClaimed(rfiContext(config, overrides)), true, JSON.stringify(overrides));
    assert.equal(
      rfiPrepareAdmitted(rfiContext(config, overrides)),
      false,
      JSON.stringify(overrides),
    );
    assert.equal(register(rfiContext(config, overrides)), null, JSON.stringify(overrides));
  }
});

test("prepare posts issues only and report posts the outcome, with the host attestation", async () => {
  const config = runtime();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), authorization: init.headers.authorization });
    const action = calls.at(-1).body.action;
    return action === "prepare"
      ? Response.json({
          ok: true,
          domainEffect: "verified",
          outboundEmail: "not_sent",
          rfiIds: ["rfi-1"],
        })
      : Response.json({ ok: true, status: "recorded" });
  };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: fetchImpl,
  });
  const prepared = await tool.execute("call-1", { action: "prepare", issues: [issue()] });
  assert.deepEqual(prepared.details, {
    ok: true,
    domainEffect: "verified",
    outboundEmail: "not_sent",
    rfiIds: ["rfi-1"],
  });
  assert.equal(JSON.stringify(prepared).includes(ATTESTATION), false);
  const reported = await tool.execute("call-2", {
    action: "report",
    outcome: { kind: "draft_prepared", summary: "Draft stored." },
  });
  assert.equal(reported.details.reported, true);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "https://fi.test/fi/api/mail-agent/rfi-prepare-draft",
      "https://fi.test/fi/api/mail-agent/rfi-prepare-draft",
    ],
  );
  assert.deepEqual(calls[0].body, {
    shadowAttestation: ATTESTATION,
    sessionKey: RFI_SESSION,
    action: "prepare",
    issues: [issue()],
  });
  assert.equal(Object.hasOwn(calls[0].body, "connectionId"), false);
  assert.equal(Object.hasOwn(calls[0].body, "projectId"), false);
  assert.equal(Object.hasOwn(calls[0].body, "expectedGeneration"), false);
  assert.equal(calls[0].authorization, "Bearer synthetic-broker-credential");
  assert.deepEqual(calls[1].body.outcome, { kind: "draft_prepared", summary: "Draft stored." });
  await assert.rejects(
    tool.execute("call-3", { action: "report", outcome: { kind: "silent", summary: "Again." } }),
    /already reported/,
  );
});

test("arguments that name a channel or project are refused before any request", async () => {
  const config = runtime();
  let called = 0;
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () => {
      called += 1;
      return Response.json({});
    },
  });
  await assert.rejects(
    tool.execute("call-1", {
      action: "prepare",
      issues: [issue()],
      connectionId: "chan-other",
      projectId: "project-other",
    }),
    RfiPrepareDraftRefusal,
  );
  await assert.rejects(
    tool.execute("call-2", {
      action: "prepare",
      issues: [{ ...issue(), href: "https://mail.google.com/mail" }],
    }),
    RfiPrepareDraftRefusal,
  );
  assert.equal(called, 0);
});

test("prepare posts bounded source clippings and still refuses a channel or a file path", async () => {
  const config = runtime();
  const calls = [];
  const clip = { documentId: "doc-pdf", sha256: "a".repeat(64), pages: [2] };
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({
      ok: true,
      domainEffect: "verified",
      outboundEmail: "not_sent",
      rfiIds: ["rfi-1"],
      clippings: [
        {
          sourceDocumentId: "doc-pdf",
          pages: [2],
          status: "attached",
          storagePath: "/secret/source.pdf",
        },
      ],
    });
  };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: fetchImpl,
  });
  const prepared = await tool.execute("call-1", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
  });
  assert.deepEqual(calls[0], {
    shadowAttestation: ATTESTATION,
    sessionKey: RFI_SESSION,
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
  });
  assert.deepEqual(prepared.details.clippings, [
    { sourceDocumentId: "doc-pdf", pages: [2], status: "attached" },
  ]);
  assert.equal(prepared.details.ok, true);
  assert.equal(JSON.stringify(prepared).includes("storagePath"), false);
  assert.equal(JSON.stringify(prepared).includes("/secret"), false);
  await assert.rejects(
    tool.execute("call-2", {
      action: "prepare",
      issues: [issue()],
      clippings: [{ ...clip, connectionId: "chan-other" }],
    }),
    RfiPrepareDraftRefusal,
  );
  assert.equal(calls.length, 1);
  const omitted = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () =>
      Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
      }),
  });
  await assert.rejects(
    omitted.execute("call-3", { action: "prepare", issues: [issue()], clippings: [clip] }),
    /invalid RFI draft result/,
  );
});

test("prepare posts one proposed answer and does not infer it from reconcile", async () => {
  const config = runtime();
  const calls = [];
  const clip = { documentId: "doc-pdf", sha256: "a".repeat(64), pages: [2] };
  const reply = { bodyText: "Answer from the granted sheet.", evidenceDocumentIds: ["doc-pdf"] };
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({
      ok: true,
      domainEffect: "verified",
      outboundEmail: "not_sent",
      rfiIds: ["rfi-1"],
      clippings: [
        {
          sourceDocumentId: "doc-pdf",
          pages: [2],
          status: "failed",
          error: "mail_preparation_scope_denied",
        },
      ],
      proposed: "stored",
      proposal: proposalIdentity("rfi-1", reply),
    });
  };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: fetchImpl,
  });
  const prepared = await tool.execute("call-1", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
    proposedReply: reply,
  });
  assert.deepEqual(calls[0].proposedReply, reply);
  assert.equal(Object.hasOwn(calls[0].proposedReply, "rfiId"), false);
  assert.equal(prepared.details.ok, false);
  assert.equal(prepared.details.proposed, "stored");
  assert.equal(prepared.details.clippings[0].status, "failed");
  const missing = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () =>
      Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        clippings: [{ sourceDocumentId: "doc-pdf", pages: [2], status: "attached" }],
      }),
  });
  await assert.rejects(
    missing.execute("call-2", {
      action: "prepare",
      issues: [issue()],
      clippings: [clip],
      proposedReply: reply,
    }),
    /did not store the proposed answer/,
  );
  const invented = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () =>
      Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        proposed: "stored",
      }),
  });
  await assert.rejects(
    invented.execute("call-3", { action: "prepare", issues: [issue()] }),
    /invalid RFI draft result/,
  );
  await assert.rejects(
    tool.execute("call-4", {
      action: "prepare",
      issues: [issue()],
      proposedReply: { ...reply, rfiId: "rfi-1" },
    }),
    RfiPrepareDraftRefusal,
  );
  const lostCalls = [];
  const lost = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      lostCalls.push(body.action);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        proposed: "stored",
      });
    },
  });
  const recovered = await lost.execute("call-5", {
    action: "prepare",
    issues: [issue()],
    proposedReply: reply,
  });
  assert.deepEqual(lostCalls, ["prepare", "reconcile"]);
  assert.equal(recovered.details.ok, false);
  assert.equal(recovered.details.recovered, true);
  assert.equal(recovered.details.domainEffect, "verified");
  assert.equal(recovered.details.proposed, "unknown");
  const lostDraft = [];
  const priorDraft = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      lostDraft.push(body.action);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        proposal: { status: "missing" },
      });
    },
  });
  const missingProposal = await priorDraft.execute("call-6", {
    action: "prepare",
    issues: [issue()],
    proposedReply: reply,
  });
  assert.deepEqual(lostDraft, ["prepare", "reconcile"]);
  assert.equal(missingProposal.details.ok, false);
  assert.equal(missingProposal.details.recovered, true);
  assert.equal(missingProposal.details.proposed, "missing");
  assert.equal(missingProposal.details.domainEffect, "verified");
  const matched = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        proposed: "stored",
        proposal: proposalIdentity("rfi-1", reply),
      });
    },
  });
  const confirmed = await matched.execute("call-7", {
    action: "prepare",
    issues: [issue()],
    proposedReply: reply,
  });
  assert.equal(confirmed.details.ok, true);
  assert.equal(confirmed.details.recovered, true);
  assert.equal(confirmed.details.proposed, "stored");
  const mismatched = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        proposal: { status: "stored", rfiId: "rfi-1", requestDigest: "b".repeat(64) },
      });
    },
  });
  const otherAnswer = await mismatched.execute("call-8", {
    action: "prepare",
    issues: [issue()],
    proposedReply: reply,
  });
  assert.equal(otherAnswer.details.ok, false);
  assert.equal(otherAnswer.details.recovered, true);
  assert.equal(otherAnswer.details.proposed, "unknown");
  const clippedCalls = [];
  const clipped = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      clippedCalls.push(body.action);
      if (body.action === "prepare")
        return Response.json({ error: "mail_preparation_scope_denied" }, { status: 403 });
      return Response.json({
        ok: true,
        outcome: "verified",
        domainEffect: "verified",
        operationId: "op-1",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        clippings: [{ sourceDocumentId: "doc-pdf", pages: [2], status: "attached" }],
        proposal: { status: "missing" },
      });
    },
  });
  const clipsWithoutAnswer = await clipped.execute("call-9", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
    proposedReply: reply,
  });
  assert.deepEqual(clippedCalls, ["prepare", "reconcile"]);
  assert.equal(clipsWithoutAnswer.details.ok, false);
  assert.equal(clipsWithoutAnswer.details.proposed, "missing");
  assert.equal(clipsWithoutAnswer.details.clippings[0].status, "attached");
  assert.equal(clipsWithoutAnswer.details.domainEffect, "verified");
});

test("a Fi refusal does not return response text, and a non-prod environment uses its own Fi entry", async () => {
  const prod = runtime();
  const leak = createRfiPrepareDraftTool({}, rfiContext(prod), {
    readRuntime: () => prod,
    fetch: async () =>
      Response.json({ error: "rfi_source_channel_denied", detail: QUESTION }, { status: 403 }),
  });
  await assert.rejects(
    leak.execute("call-1", { action: "prepare", issues: [issue()] }),
    (error) => {
      assert.equal(error instanceof RfiPrepareDraftRefusal, true);
      assert.equal(error.message, "rfi_source_channel_denied");
      assert.equal(error.message.includes(QUESTION), false);
      return true;
    },
  );
  const disabledProdMail = {
    enabled: false,
    orgId: "org-1",
    environment: "prod",
    agentId: "cellect-fi-user",
    model: "p/m",
  };
  const staging = runtime({ personalMail: disabledProdMail });
  const calls = [];
  const tool = createRfiPrepareDraftTool(
    {},
    rfiContext(staging, { agentAccountId: "fiuserstaging" }),
    {
      readRuntime: () => staging,
      fetch: async (url, init) => {
        calls.push({ url, authorization: init.headers.authorization });
        return Response.json({
          ok: true,
          domainEffect: "reused",
          outboundEmail: "not_sent",
          rfiIds: ["rfi-9"],
        });
      },
    },
  );
  const result = await tool.execute("call-1", { action: "prepare", issues: [issue()] });
  assert.equal(result.details.domainEffect, "reused");
  assert.equal(calls[0].url, "https://staging.fi.test/fi/api/mail-agent/rfi-prepare-draft");
  assert.equal(calls[0].authorization, "Bearer synthetic-staging-broker");
});

test("split preparation preserves explicit targets and never confirms a clipping on another RFI", async () => {
  const config = runtime();
  const targets = [
    { rfiId: "rfi-10", issuer: "Precision", externalNumber: "10" },
    { rfiId: "rfi-11", issuer: "Precision", externalNumber: "11" },
  ];
  const calls = [];
  let wrongTarget = false;
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return Response.json({
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: targets.map((target) => target.rfiId),
        targets,
        ...(body.clippings
          ? {
              clippings: body.clippings.map((clip) => ({
                rfiId: wrongTarget ? "rfi-other" : clip.rfiId,
                sourceDocumentId: clip.documentId,
                pages: clip.pages,
                status: "attached",
              })),
            }
          : {}),
      });
    },
  });
  const issues = ["10", "11"].map((externalNumber) => ({ ...issue(), externalNumber }));
  assert.deepEqual(
    (await tool.execute("prepare", { action: "prepare", issues })).details.targets,
    targets,
  );
  const clippings = targets.map((target, index) => ({
    rfiId: target.rfiId,
    documentId: "drawing",
    sha256: "a".repeat(64),
    pages: [index + 1],
  }));
  assert.equal(
    (await tool.execute("clips", { action: "prepare", issues, clippings })).details.ok,
    true,
  );
  assert.deepEqual(calls[1].clippings, clippings);
  wrongTarget = true;
  assert.equal(
    (await tool.execute("wrong", { action: "prepare", issues, clippings })).details.ok,
    false,
  );
});

test("a lost proposed-answer response reconciles only its RFI and requested body", async () => {
  const config = runtime();
  const input = {
    action: "propose",
    rfiId: "rfi-11",
    bodyText: "Use detail B.",
    evidenceDocumentIds: ["drawing"],
  };
  for (const matching of [true, false]) {
    const calls = [];
    const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
      readRuntime: () => config,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.action);
        if (body.action === "propose") throw new TypeError("response lost after commit");
        return Response.json({
          outcome: "verified",
          domainEffect: "verified",
          outboundEmail: "not_sent",
          rfiIds: ["rfi-10", "rfi-11"],
          proposals: [
            { rfiId: "rfi-10", proposal: proposalIdentity("rfi-10", input) },
            {
              rfiId: "rfi-11",
              proposal: proposalIdentity(
                "rfi-11",
                matching ? input : { ...input, bodyText: "A different answer." },
              ),
            },
          ],
        });
      },
    });
    const result = await tool.execute("proposal", input);
    assert.deepEqual(calls, ["propose", "reconcile"]);
    assert.equal(result.details.ok, matching);
    assert.equal(result.details.proposed, matching ? "stored" : "unknown");
  }
});

test("read sends bounded Library queries and rejects research paths or incomplete response shapes", async () => {
  const deadlines = [];
  const timeout = mock.method(AbortSignal, "timeout", (ms) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  try {
    const config = runtime();
    const empty = { coverage: "complete", cursor: null, total: 0 };
    const document = {
      documentId: "library-drawing",
      filename: "A-201.pdf",
      text: "Verified drawing text",
      textTruncated: false,
      sha256: "a".repeat(64),
      mimeType: "application/pdf",
      pageCount: 1,
      pages: [{ number: 1, width: 300, height: 400 }],
      rfiPublication: "allowed",
    };
    const evidence = {
      attested: { provider: "gmail" },
      message: { body: QUESTION, bodyTruncated: false },
      thread: [],
      attachments: [],
      register: [],
      threadPage: empty,
      attachmentPage: empty,
      registerPage: empty,
      research: { documents: [document], incomplete: false },
    };
    const calls = [];
    let returned = evidence;
    const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
      readRuntime: () => config,
      fetch: async (_url, init) => {
        calls.push(JSON.parse(init.body));
        return Response.json({ ok: true, evidence: returned });
      },
    });
    const result = await tool.execute("research", {
      action: "read",
      queries: [" sheathing detail "],
    });
    assert.deepEqual(calls[0].queries, ["sheathing detail"]);
    assert.equal(Object.hasOwn(calls[0], "projectId"), false);
    assert.equal(result.details.evidence.research.documents[0].documentId, "library-drawing");
    assert.deepEqual(deadlines, [18 * 60_000]);
    await assert.rejects(
      tool.execute("empty", { action: "read", queries: [] }),
      RfiPrepareDraftRefusal,
    );
    await assert.rejects(
      tool.execute("many", { action: "read", queries: Array(9).fill("detail") }),
      RfiPrepareDraftRefusal,
    );
    await assert.rejects(
      tool.execute("scope", { action: "read", queries: ["detail"], projectId: "another-project" }),
      RfiPrepareDraftRefusal,
    );
    assert.equal(calls.length, 1);
    returned = {
      ...evidence,
      research: {
        documents: [{ ...document, storage_path: "/private/source" }],
        incomplete: false,
      },
    };
    await assert.rejects(
      tool.execute("path", { action: "read", queries: ["detail"] }),
      /invalid RFI evidence/,
    );
    returned = {
      ...evidence,
      research: {
        documents: [{ ...document, rfiPublication: "review_required" }],
        incomplete: true,
      },
    };
    assert.equal(
      (await tool.execute("private", { action: "read", queries: ["detail"] })).details.evidence
        .research.documents[0].rfiPublication,
      "review_required",
    );
    const { rfiPublication: _publication, ...source } = document;
    returned = { ...evidence, research: undefined, sourceDocuments: [source] };
    assert.equal(
      (await tool.execute("source", { action: "read", sourceDocumentIds: [source.documentId] }))
        .details.evidence.sourceDocuments[0].sha256,
      source.sha256,
    );
    assert.deepEqual(calls.at(-1).sourceDocumentIds, [source.documentId]);
    assert.equal(deadlines.at(-1), 18 * 60_000);
    await assert.rejects(
      tool.execute("duplicates", {
        action: "read",
        sourceDocumentIds: [source.documentId, source.documentId],
      }),
      RfiPrepareDraftRefusal,
    );
    returned.sourceDocuments = [{ ...source, documentId: "unrequested" }];
    await assert.rejects(
      tool.execute("wrong-source", { action: "read", sourceDocumentIds: [source.documentId] }),
      /invalid RFI evidence/,
    );
    returned.sourceDocuments = [{ ...source, sha256: null }];
    await assert.rejects(
      tool.execute("source-hash", { action: "read", sourceDocumentIds: [source.documentId] }),
      /invalid RFI evidence/,
    );
    returned.sourceDocuments = [{ ...source, storage_path: "/private/file" }];
    await assert.rejects(
      tool.execute("source-path", { action: "read", sourceDocumentIds: [source.documentId] }),
      /invalid RFI evidence/,
    );
  } finally {
    timeout.mock.restore();
  }
});

test("read posts no issues and returns the attested evidence", async () => {
  const config = runtime({
    personalMail: {
      enabled: false,
      orgId: "org-1",
      environment: "prod",
      agentId: "cellect-fi-user",
      model: "p/m",
    },
  });
  const calls = [];
  const evidence = {
    attested: {
      provider: "gmail",
      projectId: "project-1",
      channelId: "chan-1",
      providerMessageId: "gmail-1",
      revision: "2026-11-04T18:27:53.000Z",
      generation: 1,
      environment: "prod",
    },
    message: {
      role: "granted",
      subject: "RFI 12",
      sender: "Precision gc@example.com",
      receivedAt: "2026-11-04T18:00:00Z",
      body: "Issuer: Precision\nNumber: 12\nQuestion: Confirm exterior sheathing.\n",
      bodyTruncated: false,
    },
    thread: [],
    attachments: [
      {
        documentId: "doc-1",
        filename: "rfi.txt",
        text: "sheet note",
        textTruncated: false,
        sha256: null,
        mimeType: "text/plain",
        pageCount: null,
        pages: [],
      },
    ],
    register: [],
    threadPage: emptyPage(),
    attachmentPage: emptyPage(1),
    registerPage: emptyPage(),
  };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ ok: true, evidence });
    },
  });
  const result = await tool.execute("call-1", { action: "read" });
  assert.equal(calls[0].action, "read");
  assert.equal(Object.hasOwn(calls[0], "issues"), false);
  assert.equal(result.details.evidence.message.body.includes("Confirm exterior sheathing."), true);
  assert.equal(JSON.stringify(result).includes(ATTESTATION), false);
  await assert.rejects(
    tool.execute("call-2", { action: "read", issues: [issue()] }),
    RfiPrepareDraftRefusal,
  );
  await tool.execute("call-3", { action: "read", threadCursor: "cursor-1" });
  assert.equal(calls.at(-1).threadCursor, "cursor-1");
  const incomplete = {
    ...evidence,
    registerPage: { coverage: "complete", cursor: null, total: 51 },
  };
  const refused = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () => Response.json({ ok: true, evidence: incomplete }),
  });
  await assert.rejects(refused.execute("call-4", { action: "read" }), /invalid RFI evidence/);
});

test("a missing or personal-mail environment does not choose Fi and does not fetch", async () => {
  const config = runtime({
    personalMail: {
      enabled: false,
      orgId: "org-1",
      environment: "prod",
      agentId: "cellect-fi-user",
      model: "p/m",
    },
  });
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return Response.json({});
  };
  const previous = process.env.FI_THREADS_ENV_BY_ACCOUNT;
  try {
    for (const map of [
      "",
      "[]",
      JSON.stringify({ other: "prod" }),
      JSON.stringify({ fiuser: "qa" }),
      "not-json",
    ]) {
      process.env.FI_THREADS_ENV_BY_ACCOUNT = map;
      const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
        readRuntime: () => config,
        fetch: fetchImpl,
      });
      await assert.rejects(tool.execute("call", { action: "read" }), /not attested/);
    }
    process.env.FI_THREADS_ENV_BY_ACCOUNT = JSON.stringify({ fiuser: "prod" });
    const stamped = createRfiPrepareDraftTool({}, rfiContext(config, { fiEnvironment: "nope" }), {
      readRuntime: () => config,
      fetch: fetchImpl,
    });
    await assert.rejects(stamped.execute("call", { action: "read" }), /not attested/);
  } finally {
    process.env.FI_THREADS_ENV_BY_ACCOUNT = previous;
  }
  assert.equal(called, 0);
});

test("a stale invocation, an aborted signal, and a fetch timeout never return a draft", async () => {
  const config = runtime();
  let called = 0;
  const stale = createRfiPrepareDraftTool(
    {},
    rfiContext(config, {
      assertInvocationCurrent() {
        throw new Error("stale invocation");
      },
    }),
    {
      readRuntime: () => config,
      fetch: async () => {
        called += 1;
        return Response.json({});
      },
    },
  );
  await assert.rejects(stale.execute("call", { action: "read" }), /stale invocation/);
  const aborted = new AbortController();
  aborted.abort();
  const abortTool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () => {
      called += 1;
      return Response.json({});
    },
  });
  await assert.rejects(abortTool.execute("call", { action: "read" }, aborted.signal), /aborted/);
  const timeoutTool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    timeoutMs: 20,
    fetch: async (_url, init) =>
      new Promise((_resolve, reject) => {
        const fail = () => {
          clearTimeout(keepAlive);
          const error = new Error("The operation was aborted due to timeout");
          error.name = "TimeoutError";
          reject(error);
        };
        const keepAlive = setTimeout(() => {
          const error = new Error("timeout signal did not abort");
          reject(error);
        }, 500);
        if (init.signal?.aborted) fail();
        else init.signal?.addEventListener("abort", fail, { once: true });
      }),
  });
  await assert.rejects(timeoutTool.execute("call", { action: "read" }), (error) => {
    assert.equal(error instanceof RfiPrepareDraftRefusal, true);
    assert.equal(error.message, "Fi did not answer the evidence read in time.");
    assert.equal(error.message.includes("no RFI draft was written"), false);
    return true;
  });
  let checks = 0;
  let phase = "before";
  const guardedContext = rfiContext(config, {
    assertInvocationCurrent() {
      checks += 1;
      if (phase === "after") throw new Error("invocation ended");
    },
  });
  const inner = createRfiPrepareDraftTool({}, guardedContext, {
    readRuntime: () => config,
    fetch: async () => {
      phase = "after";
      return Response.json({
        ok: true,
        evidence: {
          attested: { provider: "gmail" },
          message: { body: "", bodyTruncated: false },
          thread: [],
          attachments: [],
          register: [],
          threadPage: emptyPage(),
          attachmentPage: emptyPage(),
          registerPage: emptyPage(),
        },
      });
    },
  });
  const guarded = guardRequesterTool(inner, guardedContext);
  await assert.rejects(guarded.execute("call", { action: "read" }), /invocation ended/);
  assert.equal(called, 0);
  assert.ok(checks >= 4);
});

function hangUntilTimeout(init) {
  return new Promise((_resolve, reject) => {
    const fail = () => {
      clearTimeout(keepAlive);
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      reject(error);
    };
    const keepAlive = setTimeout(() => reject(new Error("timeout signal did not abort")), 500);
    if (init.signal?.aborted) fail();
    else init.signal?.addEventListener("abort", fail, { once: true });
  });
}

test("a lost prepare response reconciles the operation and does not claim nothing was written", async () => {
  const config = runtime();
  const operationId = "a".repeat(64);
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    timeoutMs: 20,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare") return hangUntilTimeout(init);
      assert.equal(body.action, "reconcile");
      return Response.json({
        ok: true,
        outcome: "verified",
        operationId,
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        domainEffect: "verified",
      });
    },
  });
  const result = await tool.execute("call", { action: "prepare", issues: [issue()] });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.domainEffect, "verified");
  assert.deepEqual(result.details.rfiIds, ["rfi-1"]);
  assert.equal(result.details.recovered, true);
  assert.equal(result.details.operationId, operationId);
  assert.equal(JSON.stringify(result).includes("no RFI draft was written"), false);
});

test("a lost prepare whose reconcile also fails stays outcome_unknown", async () => {
  const config = runtime();
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    timeoutMs: 20,
    fetch: async (_url, init) => {
      calls.push(JSON.parse(init.body).action);
      return hangUntilTimeout(init);
    },
  });
  const result = await tool.execute("call", { action: "prepare", issues: [issue()] });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.ok, false);
  assert.equal(result.details.outcome, "outcome_unknown");
  assert.equal(result.details.workerReconcile, "rfi.prepare_draft");
  assert.equal(result.details.reconcile, undefined);
  assert.match(result.details.text, /outcome is unknown/);
  assert.match(result.details.text, /no reconcile tool action/);
  assert.match(result.details.text, /worker reconciles/);
  assert.equal(/action"\s*:\s*"reconcile"/.test(JSON.stringify(result)), false);
  assert.equal(JSON.stringify(result).includes("no RFI draft was written"), false);
});

test("a prepare whose response body is lost reconciles and does not claim a non-effect", async () => {
  const config = runtime();
  const operationId = "b".repeat(64);
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      assert.equal(body.action, "reconcile");
      return Response.json({
        ok: true,
        outcome: "verified",
        operationId,
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        domainEffect: "verified",
      });
    },
  });
  const result = await tool.execute("call", { action: "prepare", issues: [issue()] });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.domainEffect, "verified");
  assert.equal(result.details.recovered, true);
  assert.equal(JSON.stringify(result).includes("no RFI draft was written"), false);
});

test("a prepare 5xx stays unknown when reconcile cannot record an effect", async () => {
  const config = runtime();
  const operationId = "c".repeat(64);
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare")
        return Response.json({ error: "unavailable" }, { status: 503 });
      return Response.json({
        ok: true,
        outcome: "outcome_unknown",
        operationId,
        outboundEmail: "not_sent",
        rfiIds: [],
      });
    },
  });
  const result = await tool.execute("call", { action: "prepare", issues: [issue()] });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.ok, false);
  assert.equal(result.details.outcome, "outcome_unknown");
  assert.equal(result.details.operationId, operationId);
  assert.equal(JSON.stringify(result).includes("fi_status_503"), false);
  assert.equal(JSON.stringify(result).includes("no RFI draft was written"), false);
  assert.match(result.details.text, /no reconcile tool action/);
});

test("a clipping that did not attach stays with the draft and is not reported complete", async () => {
  const config = runtime();
  const operationId = "d".repeat(64);
  const clip = { documentId: "doc-pdf", sha256: "a".repeat(64), pages: [2] };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () =>
      Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId,
        clippings: [
          {
            sourceDocumentId: "doc-pdf",
            pages: [2],
            status: "failed",
            error: "mail_preparation_scope_denied",
          },
        ],
      }),
  });
  const result = await tool.execute("call", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
  });
  assert.equal(result.details.ok, false);
  assert.equal(result.details.domainEffect, "verified");
  assert.deepEqual(result.details.clippings, [
    {
      sourceDocumentId: "doc-pdf",
      pages: [2],
      status: "failed",
      error: "mail_preparation_scope_denied",
    },
  ]);
  assert.match(result.details.text, new RegExp(operationId));
  assert.match(result.details.text, /did not complete/);
  assert.equal(JSON.stringify(result).includes('"status": "attached"'), false);
});

test("a lost clipping response keeps the draft and does not invent an attached excerpt", async () => {
  const config = runtime();
  const operationId = "e".repeat(64);
  const clip = { documentId: "doc-pdf", sha256: "a".repeat(64), pages: [2] };
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        outcome: "verified",
        domainEffect: "verified",
        operationId,
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        clippings: [{ sourceDocumentId: "doc-pdf", pages: [2], status: "not_attempted" }],
      });
    },
  });
  const result = await tool.execute("call", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
  });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.ok, false);
  assert.equal(result.details.domainEffect, "verified");
  assert.equal(result.details.recovered, true);
  assert.deepEqual(result.details.clippings, [
    { sourceDocumentId: "doc-pdf", pages: [2], status: "not_attempted" },
  ]);
  assert.equal(JSON.stringify(result).includes('"status": "attached"'), false);
});

test("a definite prepare refusal is not reconciled", async () => {
  const config = runtime();
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      calls.push(JSON.parse(init.body).action);
      return Response.json({ error: "rfi_source_revision_stale" }, { status: 403 });
    },
  });
  await assert.rejects(
    tool.execute("call", { action: "prepare", issues: [issue()] }),
    /rfi_source_revision_stale/,
  );
  assert.deepEqual(calls, ["prepare"]);
});

test("a clipping refusal reconciles a committed draft and still refuses a pre-write failure", async () => {
  const config = runtime();
  const operationId = "f".repeat(64);
  const clip = { documentId: "doc-pdf", sha256: "a".repeat(64), pages: [2] };
  const committed = [];
  const committedTool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      committed.push(body.action);
      if (body.action === "prepare")
        return Response.json({ error: "mail_preparation_scope_denied" }, { status: 403 });
      return Response.json({
        ok: true,
        outcome: "verified",
        domainEffect: "verified",
        operationId,
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        clippings: [
          {
            sourceDocumentId: "doc-pdf",
            pages: [2],
            status: "failed",
            error: "mail_preparation_scope_denied",
          },
        ],
      });
    },
  });
  const kept = await committedTool.execute("call", {
    action: "prepare",
    issues: [issue()],
    clippings: [clip],
  });
  assert.deepEqual(committed, ["prepare", "reconcile"]);
  assert.equal(kept.details.domainEffect, "verified");
  assert.equal(kept.details.clippings[0].status, "failed");
  assert.equal(kept.details.ok, false);
  const refused = [];
  const refusedTool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      refused.push(body.action);
      if (body.action === "prepare")
        return Response.json({ error: "rfi_source_revision_stale" }, { status: 403 });
      return Response.json({
        ok: true,
        outcome: "none",
        outboundEmail: "not_sent",
        rfiIds: [],
        operationId,
      });
    },
  });
  await assert.rejects(
    refusedTool.execute("call", { action: "prepare", issues: [issue()], clippings: [clip] }),
    /rfi_source_revision_stale/,
  );
  assert.deepEqual(refused, ["prepare", "reconcile"]);
});

test("reconcile is not a model action", async () => {
  const config = runtime();
  let called = 0;
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () => {
      called += 1;
      return Response.json({ ok: true });
    },
  });
  assert.deepEqual(tool.parameters.properties.action.enum, [
    "read",
    "prepare",
    "prepare_page",
    "propose",
    "report",
  ]);
  await assert.rejects(
    tool.execute("call", { action: "reconcile" }),
    /Unsupported RFI draft action/,
  );
  assert.equal(called, 0);
});

test("prepare posts professional authors and does not treat a draft receipt as credit", async () => {
  const config = runtime();
  const authors = [
    { role: "engineer", name: "Loukya Chintalacheruvu", evidenceDocumentId: "doc-engineer" },
  ];
  const calls = [];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        authors: "stored",
        authorCredit: authorIdentity("rfi-1", authors),
      });
    },
  });
  assert.equal(tool.description.includes("professional authors"), true);
  assert.equal(tool.description.includes("outstanding dependencies"), true);
  assert.equal(/project library|searchAuthorizedDocuments/i.test(tool.description), false);
  const prepared = await tool.execute("call-1", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: authors,
  });
  assert.deepEqual(calls[0].professionalAuthors, authors);
  assert.equal(prepared.details.ok, true);
  assert.equal(prepared.details.authors, "stored");
  await assert.rejects(
    tool.execute("call-2", {
      action: "prepare",
      issues: [issue(), { ...issue(), externalNumber: "13" }],
      professionalAuthors: authors,
    }),
    RfiPrepareDraftRefusal,
  );
  await assert.rejects(
    tool.execute("call-3", {
      action: "prepare",
      issues: [issue()],
      professionalAuthors: [{ ...authors[0], evidenceRef: "doc-engineer" }],
    }),
    RfiPrepareDraftRefusal,
  );
  assert.equal(calls.length, 1);
  const invented = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () =>
      Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        authors: "stored",
      }),
  });
  await assert.rejects(
    invented.execute("call-4", { action: "prepare", issues: [issue()] }),
    /invalid RFI draft result/,
  );
  const lost = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
      });
    },
  });
  const recovered = await lost.execute("call-5", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: authors,
  });
  assert.equal(recovered.details.ok, false);
  assert.equal(recovered.details.recovered, true);
  assert.equal(recovered.details.authors, "unknown");
  assert.equal(recovered.details.domainEffect, "verified");
  const priorDraft = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        authorCredit: { status: "missing" },
      });
    },
  });
  const missingCredit = await priorDraft.execute("call-6", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: authors,
  });
  assert.equal(missingCredit.details.ok, false);
  assert.equal(missingCredit.details.recovered, true);
  assert.equal(missingCredit.details.authors, "missing");
  const matched = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        authors: "stored",
        authorCredit: authorIdentity("rfi-1", authors),
      });
    },
  });
  const confirmed = await matched.execute("call-7", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: authors,
  });
  assert.equal(confirmed.details.ok, true);
  assert.equal(confirmed.details.recovered, true);
  assert.equal(confirmed.details.authors, "stored");
  const mismatched = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.action === "prepare")
        return {
          status: 200,
          json: async () => {
            throw new SyntaxError("body lost");
          },
        };
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        operationId: "op-1",
        authorCredit: { status: "stored", rfiId: "rfi-1", requestDigest: "b".repeat(64) },
      });
    },
  });
  const otherAuthor = await mismatched.execute("call-8", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: authors,
  });
  assert.equal(otherAuthor.details.ok, false);
  assert.equal(otherAuthor.details.recovered, true);
  assert.equal(otherAuthor.details.authors, "unknown");
});

test("prepare posts two roles on one document, collapses a duplicate, and refuses a caller hash", async () => {
  const config = runtime();
  const calls = [];
  const both = [
    { role: "architect", name: "Jensen Vasil", evidenceDocumentId: "doc-reply" },
    { role: "engineer", name: "Loukya Chintalacheruvu", evidenceDocumentId: "doc-reply" },
  ];
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return Response.json({
        ok: true,
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["rfi-1"],
        authors: "stored",
        authorCredit: authorIdentity("rfi-1", body.professionalAuthors),
      });
    },
  });
  assert.equal(tool.description.includes("forwarding mailbox sender"), true);
  assert.equal(tool.description.includes("sourceSha256"), false);
  const prepared = await tool.execute("call-1", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: both,
  });
  assert.deepEqual(calls[0].professionalAuthors, both);
  assert.equal(prepared.details.authors, "stored");
  assert.equal(prepared.details.authorCredit, undefined);
  const duplicate = [
    { role: "engineer", name: "Loukya   Chintalacheruvu", evidenceDocumentId: "doc-engineer" },
    { role: "engineer", name: "Loukya Chintalacheruvu", evidenceDocumentId: "doc-engineer" },
  ];
  const canonical = [
    { role: "engineer", name: "Loukya Chintalacheruvu", evidenceDocumentId: "doc-engineer" },
  ];
  const collapsed = await tool.execute("call-2", {
    action: "prepare",
    issues: [issue()],
    professionalAuthors: duplicate,
  });
  assert.deepEqual(calls[1].professionalAuthors, canonical);
  assert.equal(collapsed.details.authors, "stored");
  assert.equal(collapsed.details.authorCredit, undefined);
  await assert.rejects(
    tool.execute("call-3", {
      action: "prepare",
      issues: [issue()],
      professionalAuthors: [{ ...both[0], sourceSha256: "ab".repeat(32) }],
    }),
    /role, name, and evidenceDocumentId/,
  );
  assert.equal(calls.length, 2);
});

test("read accepts outstanding dependencies and answer scope and refuses author credit on the register", async () => {
  const config = runtime();
  const row = {
    id: "rfi-11",
    number: "11",
    status: "draft",
    question: "Confirm the missing architect dependency.",
    officialAnswer: null,
    revision: 0,
    updatedAt: "2026-11-12T00:00:00.000Z",
    dependencies: [
      {
        id: "architect-reply",
        kind: "architect_confirmation",
        status: "outstanding",
        summary: "Waiting on the architect at [Private email source]",
      },
    ],
    answerScope: { covers: ["sheathing"], closesIssue: false },
  };
  const evidence = {
    attested: { provider: "gmail" },
    message: { body: "Question", bodyTruncated: false },
    thread: [],
    attachments: [],
    register: [row],
    threadPage: emptyPage(),
    attachmentPage: emptyPage(),
    registerPage: emptyPage(1),
  };
  const accepted = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async () => Response.json({ ok: true, evidence }),
  });
  const result = await accepted.execute("call-1", { action: "read" });
  assert.equal(result.details.evidence.register[0].answerScope.closesIssue, false);
  assert.equal(Object.hasOwn(result.details.evidence.register[0], "professionalAuthors"), false);
  const refused = async (register) => {
    const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
      readRuntime: () => config,
      fetch: async () => Response.json({ ok: true, evidence: { ...evidence, register } }),
    });
    await assert.rejects(tool.execute("call", { action: "read" }), /invalid RFI evidence read/);
  };
  await refused([
    {
      ...row,
      professionalAuthors: [
        { role: "engineer", name: "Loukya Chintalacheruvu", evidenceRef: "doc-engineer" },
      ],
    },
  ]);
  await refused([
    {
      ...row,
      dependencies: [
        { ...row.dependencies[0], summary: "See https://mail.google.com/mail/u/0/#all/private" },
      ],
    },
  ]);
  await refused([{ ...row, dependencies: [{ ...row.dependencies[0], status: "satisfied" }] }]);
});

test("a later issue page reconciles only its exact page, never the first twenty receipts", async () => {
  const config = runtime(),
    calls = [],
    nextIssue = { ...issue(), externalNumber: "21" };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.action === "prepare_page") throw new TypeError("lost response");
      // An old/base response cannot confirm this page even if it names a draft.
      return Response.json({
        ok: true,
        outcome: "verified",
        domainEffect: "verified",
        outboundEmail: "not_sent",
        rfiIds: ["old-rfi"],
      });
    },
  });
  const result = await tool.execute("page", { action: "prepare_page", issues: [nextIssue] });
  assert.deepEqual(
    calls.map((call) => call.action),
    ["prepare_page", "reconcile_page"],
  );
  assert.deepEqual(calls[1].issues, [nextIssue]);
  assert.equal(result.details.outcome, "outcome_unknown");
  assert.equal(JSON.stringify(result.details).includes("old-rfi"), false);
});

test("a committed later issue page recovers its own targets after response loss", async () => {
  const config = runtime(),
    calls = [],
    nextIssue = { ...issue(), externalNumber: "21" };
  const tool = createRfiPrepareDraftTool({}, rfiContext(config), {
    readRuntime: () => config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare_page") throw new TypeError("lost body");
      return Response.json({
        ok: true,
        outcome: "verified",
        domainEffect: "verified",
        pageDigest: "a".repeat(64),
        outboundEmail: "not_sent",
        rfiIds: ["rfi-21"],
        targets: [{ rfiId: "rfi-21", issuer: nextIssue.issuer, externalNumber: "21" }],
      });
    },
  });
  const result = await tool.execute("page", { action: "prepare_page", issues: [nextIssue] });
  assert.deepEqual(calls, ["prepare_page", "reconcile_page"]);
  assert.deepEqual(result.details.rfiIds, ["rfi-21"]);
  assert.equal(result.details.recovered, true);
  assert.equal(tool.parameters.properties.action.enum.includes("reconcile_page"), false);
});
