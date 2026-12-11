import assert from "node:assert/strict";
import test from "node:test";
import { beginFiProof } from "./fi-proof.js";

const context = () => ({
  agentId: "cellect-main",
  nativeChannelId: "!room:matrix.test",
  requesterSenderId: "@owner:matrix.test",
  sessionKey: "selected-room",
});
const result = () => ({
  ok: true,
  agentId: "cellect-main",
  orgId: "tenant-terra",
  credentialClass: "operator",
});

test("operator proof requires exact configured main, class and nonempty selected org", () => {
  const ctx = context(),
    fi = { operatorAgentId: "cellect-main" };
  assert.equal(beginFiProof(() => fi, ctx).accepts(result()), true);
  for (const patch of [
    { agentId: "cellect-fi-admin" },
    { orgId: "" },
    { orgId: " " },
    { orgId: null },
    { credentialClass: undefined },
    { credentialClass: "tenant" },
    { ok: false },
  ])
    assert.equal(beginFiProof(() => fi, ctx).accepts({ ...result(), ...patch }), false);
  for (const invalid of [
    { operatorAgentId: "other" },
    { ...fi, matrixTenantOrgId: "" },
    { ...fi, tenantOrgId: "tenant-terra" },
    { operatorAgentId: null },
  ])
    assert.equal(beginFiProof(() => invalid, ctx).available, false);
  assert.equal(beginFiProof(() => fi, { ...ctx, agentId: "cellect-fi-admin" }).available, false);
});

test("operator org, authority and exact invocation stay pinned across asynchronous work", async () => {
  const ctx = context();
  let fi = { operatorAgentId: "cellect-main" };
  assert.equal(beginFiProof(() => fi, ctx).accepts(result()), true);
  await Promise.resolve();
  assert.equal(beginFiProof(() => fi, ctx).accepts({ ...result(), orgId: "other-tenant" }), false);
  const pending = beginFiProof(() => fi, ctx);
  fi = { ...fi, matrixTenantOrgId: "tenant-terra" };
  assert.equal(pending.accepts(result()), false);
  fi = { operatorAgentId: "cellect-main" };
  const switched = beginFiProof(() => fi, ctx);
  ctx.nativeChannelId = "!other:matrix.test";
  assert.equal(switched.accepts(result()), false);
});

test("ordinary tenant proof retains its exact org pin and accepts old classless attestations", () => {
  const ctx = { ...context(), agentId: "cellect-fi-admin" },
    fi = { matrixTenantOrgId: "tenant-terra" };
  const proof = { ok: true, agentId: ctx.agentId, orgId: "tenant-terra" };
  assert.equal(beginFiProof(() => fi, ctx).accepts(proof), true);
  assert.equal(beginFiProof(() => fi, ctx).accepts({ ...proof, credentialClass: "tenant" }), true);
  assert.equal(
    beginFiProof(() => fi, ctx).accepts({ ...proof, credentialClass: "operator" }),
    false,
  );
  assert.equal(beginFiProof(() => fi, ctx).accepts({ ...proof, orgId: "other-tenant" }), false);
  assert.equal(beginFiProof(() => ({ ...fi, tenantOrgId: "other-tenant" }), ctx).available, false);
});

test("canonical tenantOrgId also pins a non-Matrix requester without a legacy Matrix alias", () => {
  const ctx = { ...context(), agentId: "cellect-fi-admin" },
    fi = { tenantOrgId: "tenant-terra" };
  assert.equal(
    beginFiProof(() => fi, ctx).accepts({ ok: true, agentId: ctx.agentId, orgId: "tenant-terra" }),
    true,
  );
  assert.equal(
    beginFiProof(() => fi, ctx).accepts({ ok: true, agentId: ctx.agentId, orgId: "other" }),
    false,
  );
  assert.equal(beginFiProof(() => ({ ...fi, matrixTenantOrgId: "other" }), ctx).available, false);
});
