import assert from "node:assert/strict";
import test from "node:test";
import { coPrepareAdmitted, coRunClaimed, createCoPrepareDraftTool } from "./co-prepare-draft.js";
const context = {
  agentId: "cellect-fi-user",
  sessionKey: "hook:fi-co:op",
  hookRequesterAttestation: `fcw:job:${"a".repeat(43)}`,
  fiEnvironment: "dev",
};
const runtime = {
  plugins: {
    entries: {
      "fi-user": {
        config: {
          matrixEnvironments: {
            dev: { baseUrl: "http://fi.test/fi", brokerTokenEnv: "synthetic-test-broker" },
          },
        },
      },
    },
  },
};
const proposal = {
  contractId: "contract",
  issuer: "builder",
  externalNumber: "PCO-2",
  title: "Added scope",
  lines: [{ description: "Steel", amountCents: 1200 }],
};
test("CO admission is distinct from mail and RFI, before personal mail config", () => {
  assert.equal(coPrepareAdmitted(context), true);
  assert.equal(coRunClaimed(context), true);
  assert.equal(
    coPrepareAdmitted({ ...context, hookRequesterAttestation: `fsa:job:${"a".repeat(43)}` }),
    false,
  );
  assert.equal(coPrepareAdmitted({ ...context, sessionKey: "hook:fi-shadow:op" }), false);
  assert.equal(coPrepareAdmitted({ ...context, requesterSenderId: "external" }), false);
  assert.equal(coPrepareAdmitted({ ...context, agentId: "cellect-fi-admin" }), false);
});
test("CO read carries host context only and uses stamped environment", async () => {
  const calls = [];
  const tool = createCoPrepareDraftTool({}, context, {
    readRuntime: () => runtime,
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return Response.json({ ok: true, evidence: { source: { text: "scope" } } });
    },
  });
  await tool.execute("read", { action: "read" });
  assert.equal(calls[0].url, "http://fi.test/fi/api/mail-agent/co-prepare-draft");
  assert.equal(calls[0].body.workflowAttestation, context.hookRequesterAttestation);
  assert.equal(calls[0].body.sessionKey, context.sessionKey);
  await assert.rejects(tool.execute("read", { action: "read", projectId: "other" }));
  assert.equal(calls.length, 1);
});
test("lost prepare reconciles exact operation without another prepare", async () => {
  const calls = [];
  const receipt = {
    purpose: "co_preparation_receipt",
    changeOrderId: "co-1",
    domainEffect: "created",
    outboundEmail: "not_sent",
  };
  const tool = createCoPrepareDraftTool({}, context, {
    readRuntime: () => runtime,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.action);
      if (body.action === "prepare") throw new TypeError("response lost");
      return Response.json({ ok: true, outcome: "verified", receipt });
    },
  });
  const result = await tool.execute("prepare", { action: "prepare", proposal });
  assert.deepEqual(calls, ["prepare", "reconcile"]);
  assert.equal(result.details.receipt.changeOrderId, "co-1");
});
test("unknown reconciliation ends model turn without claiming no write", async () => {
  const tool = createCoPrepareDraftTool({}, context, {
    readRuntime: () => runtime,
    fetch: async () => {
      throw new TypeError("lost");
    },
  });
  const result = await tool.execute("prepare", { action: "prepare", proposal });
  assert.equal(result.details.outcome, "outcome_unknown");
  await assert.rejects(tool.execute("repeat", { action: "prepare", proposal }));
});
test("abort or stale invocation refuses before HTTP", async () => {
  let calls = 0;
  const tool = createCoPrepareDraftTool(
    {},
    {
      ...context,
      assertInvocationCurrent() {
        throw new Error("stale");
      },
    },
    {
      readRuntime: () => runtime,
      fetch: async () => {
        calls++;
        return Response.json({ ok: true });
      },
    },
  );
  await assert.rejects(tool.execute("read", { action: "read" }), /stale/);
  assert.equal(calls, 0);
});
test("installed registration declares and instantiates CO under its sole native allowlist", async () => {
  const { default: plugin } = await import("./index.js");
  let factory, names;
  plugin.register({
    registerTool(fn, options) {
      factory = fn;
      names = options.names;
    },
  });
  assert.ok(names.includes("co_prepare_draft"));
  assert.deepEqual(
    factory(context).map((tool) => tool.name),
    ["co_prepare_draft"],
  );
  assert.equal(factory({ ...context, hookRequesterAttestation: undefined }), null);
  assert.equal(
    factory({ ...context, hookRequesterAttestation: `fsa:job:${"a".repeat(43)}` }),
    null,
  );
});
test("partial batch response stops model writes even when HTTP succeeded", async () => {
  const tool = createCoPrepareDraftTool({}, context, {
    readRuntime: () => runtime,
    fetch: async () =>
      Response.json({
        ok: true,
        outcome: "outcome_unknown",
        receipts: [{ changeOrderId: "co-1", outboundEmail: "not_sent" }],
        failures: [{ code: "source_changed" }],
      }),
  });
  const result = await tool.execute("batch", {
    action: "prepare_batch",
    batch: { proposals: [proposal], coverage: "partial", continuation: "page-2" },
  });
  assert.equal(result.details.outcome, "outcome_unknown");
  await assert.rejects(tool.execute("again", { action: "prepare", proposal }));
});
test("lost batch with a definite later refusal still reconciles committed siblings", async () => {
  const actions = [];
  const tool = createCoPrepareDraftTool({}, context, {
    readRuntime: () => runtime,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      actions.push(body.action);
      return body.action === "prepare_batch"
        ? Response.json({ error: "revoked" }, { status: 403 })
        : Response.json({
            ok: true,
            outcome: "verified",
            receipts: [{ changeOrderId: "co-1", outboundEmail: "not_sent" }],
            fanout: { pendingChildren: 1 },
          });
    },
  });
  const result = await tool.execute("batch", {
    action: "prepare_batch",
    batch: { proposals: [proposal], coverage: "partial", continuation: "page-2" },
  });
  assert.deepEqual(actions, ["prepare_batch", "reconcile"]);
  assert.equal(result.details.receipts[0].changeOrderId, "co-1");
  await assert.rejects(
    tool.execute("another", { action: "prepare", proposal }),
    /writes are paused/,
  );
});
