import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/document-extractor", () => ({
  extractDocumentContent: vi.fn(),
}));

import { exchange } from "./fi-delegation.js";
import fiUserPlugin from "./index.js";
import { reviewRunClaimed, reviewToolAttestation } from "./review-requester.js";
import { watchRunAgent, watchRunClaimed, watchToolAttestation } from "./watch-requester.js";

type ToolFactory = (context: OpenClawPluginToolContext) => AnyAgentTool | AnyAgentTool[] | null;

const runtimeConfig = {
  plugins: {
    entries: {
      cellect: {
        config: {
          baseUrl: "https://fi.example.test",
          brokerTokenEnv: "TEST_BROKER_TOKEN",
          tenantOrgId: "org-shape",
        },
      },
    },
  },
};
const ATTESTATION = `fwa:job-1:${"A".repeat(43)}`;
const REVIEW_ATTESTATION = `pra:job-1:${"A".repeat(43)}`;
const KEY = `hook:fi-watch:${"a".repeat(40)}`;
const WATCH_JWT = "aaaa.bbbb.cccc";
const calls: Array<{ url: string; init: RequestInit }> = [];
let delegationOrgId = "org-shape";
let requesterChannel: string | undefined = "watch";

function context(agentId: string, extra: Record<string, unknown> = {}) {
  return {
    agentId,
    runId: "run-1",
    sessionKey: KEY,
    hookRequesterAttestation: ATTESTATION,
    assertInvocationCurrent: () => {},
    getRuntimeConfig: () => runtimeConfig,
    ...extra,
  } as unknown as OpenClawPluginToolContext<2>;
}
function api() {
  return createTestPluginApi({
    id: "cellect",
    name: "Fi User Delegation",
    config: runtimeConfig,
    runtime: {
      config: { current: () => runtimeConfig },
      channel: { runtimeContexts: { register: vi.fn() } },
    } as unknown as OpenClawPluginApi["runtime"],
    registerTool: () => {},
  });
}
function tools(ctx: OpenClawPluginToolContext): AnyAgentTool[] {
  const registrations: Array<{ create: ToolFactory }> = [];
  fiUserPlugin.register?.({
    ...api(),
    registerTool: (tool: unknown) => registrations.push(tool as { create: ToolFactory }),
  } as OpenClawPluginApi);
  const result = registrations[0]!.create(ctx);
  return result ? (Array.isArray(result) ? result : [result]) : [];
}
function delegationBodies(): Array<Record<string, unknown>> {
  return calls
    .filter((c) => c.url.endsWith("/api/openclaw-user-delegation"))
    .map((c) => JSON.parse(String(c.init.body)) as Record<string, unknown>);
}

beforeEach(() => {
  vi.stubEnv("TEST_BROKER_TOKEN", "broker-token");
  calls.length = 0;
  delegationOrgId = "org-shape";
  requesterChannel = "watch";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(input);
      calls.push({ url: url.href, init });
      if (url.pathname === "/api/openclaw-user-delegation") {
        return Response.json({
          user: {
            email: "o@example.com",
            orgSlug: "shape",
            orgId: delegationOrgId,
            role: "member",
          },
          gmail: { enabled: false, mailbox: null },
          ...(requesterChannel
            ? { requester: { channel: requesterChannel, email: "o@example.com" } }
            : {}),
          fi: { token: WATCH_JWT, expiresAt: Math.floor(Date.now() / 1000) + 600 },
        });
      }
      if (url.pathname.endsWith("/operations") || url.pathname.endsWith("/admin-operations")) {
        return Response.json({ ok: true, operations: [], nextOffset: null });
      }
      return Response.json({ ok: true });
    }),
  );
});
afterEach(() => vi.unstubAllEnvs());

describe("watch requester", () => {
  it("claims only the watch namespace, bare or agent-qualified", () => {
    expect(watchRunClaimed({ sessionKey: KEY })).toBe(true);
    expect(watchRunClaimed({ sessionKey: `agent:cellect-fi-admin:${KEY}` })).toBe(true);
    for (const other of ["review", "shadow", "guest"]) {
      expect(watchRunClaimed({ sessionKey: KEY.replace("fi-watch", `fi-${other}`) })).toBe(false);
    }
    expect(watchRunClaimed({ sessionKey: "agent:cellect-fi-user:matrix:!room:example.test" })).toBe(
      false,
    );
    expect(watchRunClaimed({})).toBe(false);
    expect(reviewRunClaimed({ sessionKey: KEY })).toBe(false);
  });

  it("names the run's own Fi tier and refuses another or a mismatched key", () => {
    expect(watchRunAgent(context("cellect-fi-user"))).toBe("cellect-fi-user");
    expect(watchRunAgent(context("cellect-fi-admin"))).toBe("cellect-fi-admin");
    expect(watchRunAgent(context("cellect-main"))).toBeUndefined();
    expect(
      watchRunAgent(context("cellect-fi-admin", { sessionKey: `agent:cellect-fi-user:${KEY}` })),
    ).toBeUndefined();
    expect(
      watchRunAgent(context("cellect-fi-user", { sessionKey: `hook:fi-watch:${"a".repeat(39)}` })),
    ).toBeUndefined();
  });

  it("reads an fwa: receipt only on its own run and never a review receipt", () => {
    expect(watchToolAttestation(context("cellect-fi-user"))).toBe(ATTESTATION);
    expect(watchToolAttestation(context("cellect-fi-user", { runId: undefined }))).toBeUndefined();
    expect(
      watchToolAttestation(context("cellect-fi-user", { hookRequesterAttestation: undefined })),
    ).toBeUndefined();
    expect(
      watchToolAttestation(
        context("cellect-fi-user", { hookRequesterAttestation: REVIEW_ATTESTATION }),
      ),
    ).toBeUndefined();
    expect(
      watchToolAttestation(
        context("cellect-fi-user", { hookRequesterAttestation: `${ATTESTATION}x` }),
      ),
    ).toBeUndefined();
    expect(
      reviewToolAttestation(
        context("cellect-fi-user", {
          sessionKey: KEY.replace("fi-watch", "fi-review"),
          hookRequesterAttestation: ATTESTATION,
        }),
      ),
    ).toBeUndefined();
  });
});

describe("watch delegation exchange", () => {
  it("sends the watch receipt, session and agent, and nothing of a live requester", async () => {
    const result = await exchange(
      api(),
      context("cellect-fi-admin", {
        messageChannel: "slack",
        requesterSenderId: "U0123456789",
      }),
    );
    expect(result.identity).toEqual({ channel: "agent-watch" });
    expect(result.delegation.fi.token).toBe(WATCH_JWT);
    expect(delegationBodies()).toEqual([
      { watchAttestation: ATTESTATION, sessionKey: KEY, agentId: "cellect-fi-admin" },
    ]);
  });

  it("fails closed without a valid receipt, with a private room, or for another tenant", async () => {
    for (const extra of [
      { hookRequesterAttestation: undefined },
      { hookRequesterAttestation: REVIEW_ATTESTATION },
      { sessionKey: `agent:cellect-fi-admin:${KEY}` },
    ]) {
      await expect(exchange(api(), context("cellect-fi-user", extra))).rejects.toThrow(
        "no valid Fi watch attestation",
      );
    }
    await expect(
      exchange(api(), context("cellect-fi-user"), { privateConversation: { roomId: "!r:x" } }),
    ).rejects.toThrow("no valid Fi watch attestation");
    expect(delegationBodies()).toEqual([]);
    delegationOrgId = "org-other";
    await expect(exchange(api(), context("cellect-fi-user"))).rejects.toThrow(
      "does not belong to this runtime",
    );
  });

  it("refuses a token Fi does not mark as a watch wake's and dispatches nothing", async () => {
    const tool = tools(context("cellect-fi-user"))[0]!;
    for (const channel of ["slack", "personal-agent-review", undefined]) {
      requesterChannel = channel;
      await expect(tool.execute("1", { action: "discover" }, undefined as never)).rejects.toThrow(
        "watch-scoped credential",
      );
    }
    expect(calls.some((c) => new URL(c.url).pathname.endsWith("/operations"))).toBe(false);
  });

  it("refuses an admin watch on a runtime whose admin agent is another", async () => {
    const config = runtimeConfig.plugins.entries.cellect.config as Record<string, unknown>;
    config.adminAgentId = "cellect-other-admin";
    try {
      expect(tools(context("cellect-fi-admin"))).toEqual([]);
      await expect(exchange(api(), context("cellect-fi-admin"))).rejects.toThrow(
        "does not run the admin agent",
      );
      expect(delegationBodies()).toEqual([]);
    } finally {
      delete config.adminAgentId;
    }
  });
});

describe("watch wake tools", () => {
  it("offers only the operation tool, on the watch's own token, on either tier", async () => {
    for (const [agent, route] of [
      ["cellect-fi-user", "/api/shape/operations"],
      ["cellect-fi-admin", "/api/shape/admin-operations"],
    ] as const) {
      calls.length = 0;
      const offered = tools(context(agent));
      expect(offered.map((t) => t.name)).toEqual(["cellect_operation"]);
      await offered[0]!.execute("1", { action: "discover" }, undefined as never);
      expect(delegationBodies()).toEqual([
        { watchAttestation: ATTESTATION, sessionKey: KEY, agentId: agent },
      ]);
      const call = calls.find((c) => new URL(c.url).pathname === route)!;
      expect(new Headers(call.init.headers).get("authorization")).toBe(`Bearer ${WATCH_JWT}`);
    }
  });

  it("offers nothing without a valid receipt, for another agent or on a mismatched key", () => {
    expect(tools(context("cellect-fi-user", { hookRequesterAttestation: undefined }))).toEqual([]);
    expect(
      tools(context("cellect-fi-admin", { hookRequesterAttestation: REVIEW_ATTESTATION })),
    ).toEqual([]);
    expect(tools(context("cellect-main"))).toEqual([]);
    expect(
      tools(context("cellect-fi-admin", { sessionKey: `agent:cellect-fi-user:${KEY}` })),
    ).toEqual([]);
  });
});
