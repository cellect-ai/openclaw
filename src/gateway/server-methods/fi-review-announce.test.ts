import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { handleGatewayRequest } from "../server-methods.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const { resolve, deliver } = vi.hoisted(() => ({ resolve: vi.fn(), deliver: vi.fn() }));
vi.mock("../../../extensions/cellect/api.js", () => ({ resolvePersonalReviewDelivery: resolve }));
vi.mock("./fi-review-publication.js", () => ({ publishPersonalReviewReport: deliver }));
const owner = {
  ownerEmail: "owner@example.test",
  roomId: "!main:example.test",
  jobId: "review-job-1",
};
const params = () => ({
  reviewAttestation: `pra:review-job-1:${"B".repeat(43)}`,
  childSessionKey: `hook:fi-review:${"a".repeat(40)}`,
  idempotencyKey: "first",
  label: "Personal review",
  resultText: "1. Review permit.",
});
beforeEach(() => {
  resetGatewayWorkAdmission();
  setRuntimeConfigSnapshot({});
  vi.clearAllMocks();
  resolve.mockResolvedValue(owner);
  deliver.mockImplementation(async ({ assertOwnerCurrent }) => {
    await assertOwnerCurrent();
    return { path: "direct" };
  });
});
afterEach(() => clearRuntimeConfigSnapshot());
async function call(input: Record<string, unknown> = params(), scopes = ["operator.admin"]) {
  const respond = vi.fn();
  const client: GatewayClient = {
    connId: crypto.randomUUID(),
    clientIp: "127.0.0.1",
    connect: {
      role: "operator",
      scopes,
      client: { id: "cli", version: "test", platform: "linux", mode: "cli" },
      minProtocol: 1,
      maxProtocol: 1,
    },
  };
  await handleGatewayRequest({
    req: { type: "req", id: crypto.randomUUID(), method: "fi.review.announce", params: input },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as unknown as GatewayRequestContext,
  });
  return respond;
}
it("uses fresh enrollment authority twice and the native private-Main delivery owner", async () => {
  const respond = await call();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      owner,
      resultText: params().resultText,
      assertOwnerCurrent: expect.any(Function),
    }),
  );
  expect(respond).toHaveBeenCalledWith(true, { path: "direct" });
});
it("does not let a caller choose another replay key for the accepted report", async () => {
  await call();
  await call({ ...params(), idempotencyKey: "different" });
  expect(deliver).toHaveBeenCalledTimes(2);
  const [first, second] = deliver.mock.calls;
  expect(first?.[0].idempotencyKey).toBeTypeOf("string");
  expect(second?.[0].idempotencyKey).toBe(first?.[0].idempotencyKey);
});
it("accepts a complete bounded briefing and rejects an oversized one", async () => {
  expect((await call({ ...params(), resultText: "x".repeat(24_000) })).mock.calls[0]?.[0]).toBe(
    true,
  );
  expect((await call({ ...params(), resultText: "x".repeat(24_001) })).mock.calls[0]?.[0]).toBe(
    false,
  );
});
it("answers a capability probe without resolving or publishing a report", async () => {
  const probe = {
    reviewAttestation: "probe",
    childSessionKey: "probe",
    idempotencyKey: "capability-probe",
    label: "Capability probe",
    resultText: "probe",
    capabilityProbe: true,
  };
  const response = await call(probe);
  expect(response).toHaveBeenCalledWith(true, { maxResultText: 24_000, nativePresentation: true });
  expect(resolve).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
  expect((await call(probe, ["operator.read"])).mock.calls[0]?.[0]).toBe(false);
});
it("delivers the verified presentation and refuses one changed during publication", async () => {
  const presentation = { body: "Review", openUI: { version: 1 } };
  resolve.mockResolvedValue({ ...owner, presentation });
  expect((await call()).mock.calls[0]?.[0]).toBe(true);
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({ resultText: "Review", presentation: presentation.openUI }),
  );
  resolve
    .mockResolvedValueOnce({ ...owner, presentation })
    .mockResolvedValueOnce({ ...owner, presentation: { ...presentation, body: "Changed" } });
  expect((await call()).mock.calls[0]?.[0]).toBe(false);
});
it.each([
  { roomId: "!changed:example.test" },
  { ownerEmail: "other@example.test" },
  { jobId: "another-job" },
])("refuses a changed owner, job or destination before native delivery: %j", async (change) => {
  resolve.mockResolvedValueOnce(owner).mockResolvedValueOnce({ ...owner, ...change });
  expect((await call()).mock.calls[0]?.[0]).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(deliver).toHaveBeenCalledOnce();
});
it("refuses caller destinations, wrong grant purposes and non-admin transport", async () => {
  expect((await call({ ...params(), roomId: "!other:example.test" })).mock.calls[0]?.[0]).toBe(
    false,
  );
  expect(
    (await call({ ...params(), reviewAttestation: `fsa:review-job-1:${"B".repeat(43)}` })).mock
      .calls[0]?.[0],
  ).toBe(false);
  expect((await call(params(), ["operator.read"])).mock.calls[0]?.[0]).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
});
