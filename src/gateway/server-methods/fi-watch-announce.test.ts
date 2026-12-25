import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { handleGatewayRequest } from "../server-methods.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const { resolve, deliver } = vi.hoisted(() => ({ resolve: vi.fn(), deliver: vi.fn() }));
vi.mock("../../../extensions/cellect/api.js", () => ({ resolveAgentWatchDelivery: resolve }));
vi.mock("./fi-review-publication.js", () => ({ publishPersonalReviewReport: deliver }));
const owner = { ownerEmail: "owner@example.test", agentId: "cellect-fi-user" };
const params = () => ({
  watchAttestation: `fwa:watch-job-1:${"B".repeat(43)}`,
  childSessionKey: `hook:fi-watch:${"a".repeat(40)}`,
  conversationId: "conversation-1",
  roomId: "!origin:example.test",
  idempotencyKey: "agent-watch:watch-job-1:notify",
  label: "Watch update",
  resultText: "The invoice was paid.",
});
beforeEach(() => {
  resetGatewayWorkAdmission();
  setRuntimeConfigSnapshot({});
  vi.clearAllMocks();
  resolve.mockResolvedValue(owner);
  deliver.mockResolvedValue({ path: "direct", messageId: "$posted:example.test" });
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
    req: { type: "req", id: crypto.randomUUID(), method: "fi.watch.announce", params: input },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as unknown as GatewayRequestContext,
  });
  return respond;
}

it("posts as the agent Fi names into the given room and returns the native path", async () => {
  const respond = await call();
  expect(resolve).toHaveBeenCalledOnce();
  expect(resolve.mock.calls[0]?.[1]).toMatchObject({
    watchAttestation: params().watchAttestation,
    childSessionKey: params().childSessionKey,
  });
  expect(deliver).toHaveBeenCalledWith(
    expect.objectContaining({
      owner: { ...owner, roomId: "!origin:example.test", jobId: "watch-job-1" },
      resultText: "The invoice was paid.",
      retentionIdPrefix: "watch:",
      idempotencyKey: expect.stringMatching(/^watch:[a-f0-9]{64}$/),
    }),
  );
  expect(respond).toHaveBeenCalledWith(true, {
    path: "direct",
    messageId: "$posted:example.test",
  });
});

it("keeps one replay key per Fi key, text and wake job", async () => {
  await call();
  await call();
  await call({ ...params(), idempotencyKey: "another" });
  await call({ ...params(), resultText: "A later check's update." });
  await call({ ...params(), watchAttestation: `fwa:watch-job-2:${"B".repeat(43)}` });
  const keys = deliver.mock.calls.map(([input]) => input.idempotencyKey);
  expect(keys[1]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(4);
});

it.each([
  ["a review receipt", { watchAttestation: `pra:watch-job-1:${"B".repeat(43)}` }],
  ["a shadow receipt", { watchAttestation: `fsa:watch-job-1:${"B".repeat(43)}` }],
  ["a review session", { childSessionKey: `hook:fi-review:${"a".repeat(40)}` }],
  ["a shadow session", { childSessionKey: `hook:fi-shadow:${"a".repeat(40)}` }],
  ["a malformed watch session", { childSessionKey: "hook:fi-watch:not-hex" }],
  ["a room that is not a Matrix room", { roomId: "origin" }],
])("refuses %s before asking Fi", async (_name, change) => {
  const respond = await call({ ...params(), ...change });
  expect(respond.mock.calls[0]?.[0]).toBe(false);
  expect(respond.mock.calls[0]?.[2]).toMatchObject({ message: "watch_delivery_forbidden" });
  expect(resolve).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
});

it("fails closed when Fi refuses the receipt or the post cannot be confirmed", async () => {
  resolve.mockRejectedValueOnce(new Error("watch_delivery_forbidden"));
  expect((await call()).mock.calls[0]?.[2]).toMatchObject({
    message: "watch_delivery_unavailable",
  });
  expect(deliver).not.toHaveBeenCalled();
  deliver.mockRejectedValueOnce(new Error("review_publication_audience_changed"));
  expect((await call()).mock.calls[0]?.[0]).toBe(false);
});

it("refuses unknown fields, oversized updates and non-admin transport", async () => {
  expect((await call({ ...params(), ownerEmail: "x@example.test" })).mock.calls[0]?.[0]).toBe(
    false,
  );
  expect((await call({ ...params(), resultText: "x".repeat(24_000) })).mock.calls[0]?.[0]).toBe(
    true,
  );
  expect((await call({ ...params(), resultText: "x".repeat(24_001) })).mock.calls[0]?.[0]).toBe(
    false,
  );
  expect((await call(params(), ["operator.read"])).mock.calls[0]?.[0]).toBe(false);
  expect(deliver).toHaveBeenCalledOnce();
});
