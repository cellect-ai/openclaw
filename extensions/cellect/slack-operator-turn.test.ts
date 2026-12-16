import { createHash } from "node:crypto";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { ErrorCodes } from "openclaw/plugin-sdk/gateway-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSlackOperatorTurn } from "./slack-operator-turn.js";

const route = {
  accountId: "fi-admin",
  workspaceId: "T012345678",
  channelId: "C012345678",
  threadTs: "1700000000.000001",
  sourceTs: "1700000000.000002",
  requesterSlackUserId: "U012345678",
};
const identity = {
  grantId: "93f9111f-4e66-4884-b64b-61ad88c64589",
  actorEmail: "operator@example.test",
  requesterEmail: "requester@example.test",
  agentId: "fi-admin",
};
const tenant = { orgId: "test-org", environment: "test" };
const message = "Check the source and reply in this thread.";

function fixture() {
  type Handler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
  type FixtureHandler = (
    input: Pick<Parameters<Handler>[0], "params" | "respond">,
  ) => ReturnType<Handler>;
  const handlers = new Map<string, FixtureHandler>();
  const preflight = vi.fn(async (_route: typeof route) => route);
  const enqueue = vi.fn(async () => {});
  const getContext = vi.fn(() => ({ preflight, enqueue }));
  const registerContext = vi.fn();
  const registerGatewayMethod = vi.fn((name: string, handler: FixtureHandler) => {
    handlers.set(name, handler);
  });
  const api = {
    registerGatewayMethod,
    runtime: { channel: { runtimeContexts: { get: getContext, register: registerContext } } },
  } as unknown as OpenClawPluginApi;
  registerSlackOperatorTurn(api, () => ({ baseUrl: "https://fi.example", token: "test" }));
  const request = async (verb: string, params: Record<string, unknown>) => {
    const respond = vi.fn();
    const handler = handlers.get(`slack.operatorTurn.${verb}`);
    if (!handler) {
      throw new Error("Expected registered Slack operator RPC");
    }
    await handler({ params, respond });
    return respond;
  };
  const issuedAt = Date.now();
  const timing = { issuedAt, expiresAt: issuedAt + 60_000 };
  const grant = {
    version: 1,
    ...identity,
    ...tenant,
    ...route,
    ...timing,
    messageSha256: createHash("sha256").update(message).digest("hex"),
    signature: "a".repeat(64),
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({ allowed: true, ...route, ...identity, ...tenant }),
  );
  vi.stubGlobal("fetch", fetch);
  return { request, registerGatewayMethod, preflight, enqueue, getContext, fetch, grant, timing };
}

describe("audited Slack operator turn", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("limits preflight to operator admins and rejects a different live Slack route", async () => {
    const { request, preflight, enqueue, fetch, registerGatewayMethod } = fixture();
    preflight.mockResolvedValueOnce({ ...route, threadTs: "1700000000.000003" });

    const respond = await request("preflight", route);

    for (const method of ["preflight", "start"]) {
      expect(registerGatewayMethod).toHaveBeenCalledWith(
        `slack.operatorTurn.${method}`,
        expect.any(Function),
        { scope: "operator.admin" },
      );
    }
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: ErrorCodes.UNAVAILABLE }),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects a mismatched Fi receipt and a message changed after signing", async () => {
    const { request, grant, fetch, enqueue } = fixture();
    fetch.mockResolvedValueOnce(
      Response.json({
        allowed: true,
        ...route,
        ...identity,
        ...tenant,
        requesterSlackUserId: "U999999999",
      }),
    );
    const rejected = await request("start", { grant, message });
    const changed = await request("start", { grant, message: "Altered request" });

    expect(rejected.mock.calls[0]?.[0]).toBe(false);
    expect(changed.mock.calls[0]?.[0]).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("enqueues the same verified source and grant identity on retry", async () => {
    const { request, grant, getContext, fetch, enqueue, timing } = fixture();
    const first = await request("start", { grant, message });
    const retry = await request("start", { grant, message });

    expect(getContext).toHaveBeenCalledWith({
      channelId: "slack",
      accountId: route.accountId,
      capability: "audited-operator-turn",
    });
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe("https://fi.example/api/openclaw/slack-operator-turn/consume");
      if (typeof init?.body !== "string") {
        throw new Error("Expected JSON request body");
      }
      expect(JSON.parse(init.body)).toEqual({ grant, message });
    }
    const { version, orgId, environment, signature, messageSha256 } = grant;
    const ingress = {
      ...route,
      ...identity,
      ...timing,
      message,
      authority: { version, orgId, environment, signature, messageSha256 },
    };
    expect(enqueue.mock.calls).toEqual([[ingress], [ingress]]);
    for (const response of [first, retry]) {
      expect(response).toHaveBeenCalledExactlyOnceWith(true, {
        grantId: identity.grantId,
        status: "accepted",
      });
    }
  });
});
