import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fiUserPlugin from "./index.js";

vi.mock("openclaw/plugin-sdk/retry-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/retry-runtime")>()),
  sleepWithAbort: async (_ms: number, signal?: AbortSignal) => signal?.throwIfAborted(),
}));

function plugin() {
  const hooks = new Map<string, Array<(event: never, context: never) => unknown>>();
  fiUserPlugin.register?.(
    createTestPluginApi({
      id: "cellect",
      name: "Fi User Delegation",
      config: {
        plugins: {
          entries: {
            cellect: {
              config: {
                baseUrl: "https://prod.example/fi",
                brokerTokenEnv: "FIXTURE_BROKER_PROD",
                matrixTenantOrgId: "tenant-a",
              },
            },
          },
        },
      },
      runtime: {
        channel: { runtimeContexts: { register: vi.fn() } },
      } as unknown as OpenClawPluginApi["runtime"],
      on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler as never]),
    }),
  );
  return async (name: string, event: unknown, context: unknown) => {
    for (const hook of hooks.get(name) ?? []) {
      const result = await hook(event as never, context as never);
      if (result) {
        return result;
      }
    }
    return undefined;
  };
}

describe("Matrix entitlement concurrent tool-check coalescing", () => {
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("FIXTURE_BROKER_PROD", "synthetic-prod-broker");
    vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ mainprod: "prod" }));
    fetchMock.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("coalesces concurrent in-flight tool checks on one admitted turn while rechecking sequential calls live", async () => {
    const hook = plugin();
    const ctx = {
      runId: "run-1",
      agentId: "cellect-fi-user",
      accountId: "mainprod",
      channel: "matrix",
      trigger: "user",
      senderId: "@alex:matrix.example",
      chatId: "!room:matrix.example",
      sessionKey: "agent:cellect-fi-user:matrix:group:!room:matrix.example",
      channelContext: {
        sender: { id: "@alex:matrix.example" },
        chat: { id: "!room:matrix.example", eventId: "$event" },
      },
    };
    const toolCtx = {
      runId: ctx.runId,
      agentId: ctx.agentId,
      sessionKey: ctx.sessionKey,
      requester: {
        channel: "matrix",
        senderId: ctx.senderId,
        accountId: ctx.accountId,
      },
    };
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          agentId: "cellect-fi-user",
          orgId: "tenant-a",
          audience: {
            visibility: "private",
            humanCount: 1,
            mixedAudience: false,
            requesterIsSoleHuman: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    expect(await hook("before_agent_reply", {}, ctx)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5 parallel tool calls in one step coalesce into 1 Fi HTTP check.
    let resolveBatch!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveBatch = resolve;
        }),
    );
    const abortOne = new AbortController();
    const pending = [
      hook(
        "before_tool_call",
        { toolName: "read", params: {} },
        { ...toolCtx, abortSignal: abortOne.signal },
      ),
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
    ];
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // Aborting one caller cancels only that caller; the remaining 4 still succeed.
    abortOne.abort();
    expect(await pending[0]).toMatchObject({ block: true });
    resolveBatch(
      new Response(
        JSON.stringify({
          ok: true,
          agentId: "cellect-fi-user",
          orgId: "tenant-a",
          audience: {
            visibility: "private",
            humanCount: 1,
            mixedAudience: false,
            requesterIsSoleHuman: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    expect(await Promise.all(pending.slice(1))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);

    // If audience changes during a coalesced batch, EVERY coalesced caller sees AUDIENCE_CHANGED.
    let resolveChanged!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveChanged = resolve;
        }),
    );
    const audienceBatch = [
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
      hook("before_tool_call", { toolName: "read", params: {} }, toolCtx),
    ];
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    resolveChanged(
      new Response(
        JSON.stringify({
          ok: true,
          agentId: "cellect-fi-user",
          orgId: "tenant-a",
          audience: {
            visibility: "shared",
            humanCount: 2,
            mixedAudience: true,
            requesterIsSoleHuman: false,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const audienceResults = await Promise.all(audienceBatch);
    expect(audienceResults[0]).toMatchObject({
      block: true,
      blockReason: expect.stringContaining("audience changed"),
    });
    expect(audienceResults[1]).toMatchObject({
      block: true,
      blockReason: expect.stringContaining("audience changed"),
    });

    // A subsequent sequential tool call fires a fresh live check and honors immediate revocation.
    fetchMock.mockResolvedValueOnce(new Response("Forbidden", { status: 403 }));
    const revoked = await hook("before_tool_call", { toolName: "read", params: {} }, toolCtx);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(revoked).toMatchObject({ block: true });
  });
});
