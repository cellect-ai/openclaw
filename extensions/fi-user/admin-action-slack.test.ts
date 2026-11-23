import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAdminActionOrigin, publishAdminActionCard } from "./admin-action-card.js";
import type { SlackAdminOrigin } from "./admin-action-origin.js";
import { handleSlackAdminActionClick } from "./admin-action-slack-handler.js";
import { parseSlackActionPayload } from "./admin-action-slack.js";
import {
  createRequestAdminActionTool,
  loadAdminAction,
  type AdminActionRecord,
} from "./admin-action.js";
import { approvalStores } from "./admin-action.test-support.js";
import { resolveFiUserPluginConfig } from "./fi-delegation.js";

const ORG = "org-test";
const REQUESTER = "UREQ00001";
const ADMIN_A = "UADM00001";
const ADMIN_B = "UADM00002";
const THREAD = "1710000000.000100";
const cfg = {
  channels: { slack: { botToken: "xoxb-test" } },
  plugins: {
    entries: {
      "fi-user": {
        config: {
          tenantOrgId: ORG,
          baseUrl: "https://fi.example.test",
          brokerTokenEnv: "SLACK_APPROVAL_TEST_BROKER",
        },
      },
    },
  },
};
const origin: SlackAdminOrigin = {
  channel: "slack",
  orgId: ORG,
  accountId: "fi-user",
  channelId: "C0CHANNEL1",
  threadTs: THREAD,
  requesterSlackUserId: REQUESTER,
};
const dm = (user: string) => `D${user.slice(1)}`;

function toolContext(overrides: Record<string, unknown> = {}): OpenClawPluginToolContext {
  return {
    agentId: "cellect-fi-user",
    messageChannel: "slack",
    requesterSenderId: REQUESTER,
    agentAccountId: "fi-user",
    nativeChannelId: "C0CHANNEL1",
    sessionKey: `agent:cellect-fi-user:slack:channel:C0CHANNEL1:thread:${THREAD}`,
    deliveryContext: { channel: "slack", to: "C0CHANNEL1", accountId: "fi-user", threadId: THREAD },
    getRuntimeConfig: () => cfg,
    ...overrides,
  } as unknown as OpenClawPluginToolContext;
}

const record = (overrides: Partial<AdminActionRecord> = {}): AdminActionRecord => ({
  id: "ABC234",
  task: "external_share_link",
  fields: {},
  origin,
  revision: 1,
  createdAt: Date.now(),
  status: "pending",
  requester: {
    email: "member@example.test",
    identity: { channel: "slack", requesterSenderId: REQUESTER },
  },
  slackPublications: [
    { slackUserId: ADMIN_A, channelId: dm(ADMIN_A), ts: "100.1" },
    { slackUserId: ADMIN_B, channelId: dm(ADMIN_B), ts: "100.2" },
  ],
  ...overrides,
});

type Fi = {
  reviewers: string[];
  /** Administrators Fi recognizes, by Slack id. */
  admins: Record<string, { email: string; role: string }>;
};

function harness(initial: AdminActionRecord | null = record(), fi: Partial<Fi> = {}) {
  const state: Fi = {
    reviewers: [ADMIN_A, ADMIN_B],
    admins: {
      [ADMIN_A]: { email: "a@example.test", role: "admin" },
      [ADMIN_B]: { email: "b@example.test", role: "owner" },
    },
    ...fi,
  };
  const durable = approvalStores(initial ? { [initial.id]: initial } : {});
  let counter = 0;
  const sendPayload = vi.fn(async (input: { to: string }) => {
    counter += 1;
    return { messageId: `200.${counter}`, target: { kind: "channel", id: dm(input.to.slice(5)) } };
  });
  const sendText = vi.fn(async (_input: unknown) => ({ messageId: "300.1" }));
  const api = {
    config: cfg,
    logger: { warn: vi.fn() },
    runtime: {
      config: { current: () => cfg },
      state: { openKeyedStore: durable.openKeyedStore },
      channel: { outbound: { loadAdapter: async () => ({ sendPayload, sendText }) } },
    },
  } as unknown as OpenClawPluginApi;
  const updates: Array<Record<string, unknown>> = [];
  const authorizeBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url === "https://slack.com/api/chat.update") {
        updates.push(body);
        return Response.json({ ok: true });
      }
      if (url.endsWith("/admin-action-reviewers")) {
        return Response.json({
          reviewers: state.reviewers.map((slackUserId) => ({ slackUserId })),
        });
      }
      if (url.endsWith("/admin-action-authorize")) {
        authorizeBodies.push(body);
        const admin = state.admins[body.reviewerSlackUserId];
        return admin
          ? Response.json({
              ok: true,
              orgId: ORG,
              slackUserId: body.reviewerSlackUserId,
              role: admin.role,
              email: admin.email,
            })
          : new Response("no", { status: 403 });
      }
      if (url.endsWith("/openclaw-user-delegation")) {
        const admin = state.admins[body.requesterSenderId];
        const member = body.requesterSenderId === REQUESTER;
        return admin || member
          ? Response.json({
              user: {
                email: admin?.email ?? "member@example.test",
                orgSlug: "test",
                orgId: ORG,
                role: admin?.role ?? "member",
              },
              fi: { token: "t", expiresAt: 1_900_000_000 },
              gmail: { enabled: false, mailbox: null },
            })
          : new Response("none", { status: 404 });
      }
      if (url.includes("fi-view/context")) {
        return Response.json({
          resource: { kind: "company", id: "company-a", name: "Company A", synthetic: false },
        });
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
  return { api, state, durable, sendPayload, sendText, updates, authorizeBodies };
}

type Click = { reply: ReturnType<typeof vi.fn>; edit: ReturnType<typeof vi.fn> };
function click(
  h: ReturnType<typeof harness>,
  who: string,
  payload: string,
  ts = who === ADMIN_A ? "100.1" : "100.2",
) {
  const spies: Click = { reply: vi.fn(async () => {}), edit: vi.fn(async () => {}) };
  const result = handleSlackAdminActionClick(h.api, {
    accountId: "fi-user",
    senderId: who,
    conversationId: dm(who),
    interaction: { kind: "button", payload, messageTs: ts },
    respond: { reply: spies.reply as never, editMessage: spies.edit as never },
  });
  return { result, ...spies };
}
const stored = async (h: ReturnType<typeof harness>) => (await loadAdminAction(h.api, "ABC234"))!;

beforeEach(() => {
  vi.stubEnv("SLACK_APPROVAL_TEST_BROKER", "test-broker");
});

describe("Slack approval origin", () => {
  const config = resolveFiUserPluginConfig(cfg.plugins.entries["fi-user"].config);
  const api = {} as OpenClawPluginApi;
  const identity = { channel: "slack" as const, requesterSenderId: REQUESTER };

  it("binds only host-selected routing and the verified sender", () => {
    expect(prepareAdminActionOrigin(api, toolContext(), config, identity)).toEqual(origin);
  });

  it("refuses an unverified or missing sender, a mismatched route and any other channel's route", () => {
    for (const [context, who] of [
      [toolContext(), undefined],
      [toolContext(), { channel: "slack" as const, requesterSenderId: "not-a-user" }],
      [toolContext({ deliveryContext: { channel: "matrix", to: "room:!r:x" } }), identity],
      [toolContext({ deliveryContext: undefined }), identity],
      [toolContext({ nativeChannelId: undefined, sessionKey: "agent:other" }), identity],
      [
        toolContext({
          deliveryContext: { channel: "slack", to: "C0CHANNEL1", accountId: "other" },
        }),
        identity,
      ],
      [
        toolContext({
          deliveryContext: {
            channel: "slack",
            to: "C0CHANNEL1",
            accountId: "fi-user",
            threadId: "1.2",
          },
        }),
        identity,
      ],
    ] as const) {
      expect(() => prepareAdminActionOrigin(api, context, config, who)).toThrow(
        /Cannot bind this approval/,
      );
    }
    expect(() =>
      prepareAdminActionOrigin(api, toolContext(), { ...config, tenantOrgId: "" }, identity),
    ).toThrow(/Cannot bind/);
  });

  it("never takes the origin from model-supplied parameters", async () => {
    const h = harness(null);
    vi.mocked(fetch);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    await tool.execute("r", {
      task: "company_wiring_share",
      companyId: "company-a",
      recipientEmail: "x@example.test",
      requesterSlackUserId: ADMIN_A,
      channelId: "C0OTHER001",
      accountId: "elsewhere",
    } as never);
    const [saved] = [...h.durable.namespaces.get("admin-actions")!.values()] as AdminActionRecord[];
    expect(saved!.origin).toEqual(origin);
  });
});

describe("Slack publication", () => {
  const wiring = {
    task: "company_wiring_share",
    companyId: "company-a",
    recipientEmail: "other@example.test",
  };

  it("files nothing and says so when no administrator can receive it", async () => {
    const h = harness(null, { reviewers: [] });
    const tool = createRequestAdminActionTool(h.api, toolContext());
    await expect(tool.execute("r", wiring)).rejects.toThrow(
      /No administrator can receive this request in Slack; ask them directly/,
    );
    expect([...h.durable.namespaces.get("admin-actions")!.values()]).toHaveLength(0);
    expect(h.sendPayload).not.toHaveBeenCalled();
  });

  it("sends a private card to every reviewer and records each receipt", async () => {
    const h = harness(null);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const result = await tool.execute("r", wiring);
    expect(result.details).toMatchObject({
      status: "pending_approval",
      tellRequester: expect.stringContaining("privately"),
    });
    expect(h.sendPayload).toHaveBeenCalledTimes(2);
    const first = h.sendPayload.mock.calls[0]![0] as unknown as {
      to: string;
      text: string;
      payload: { channelData: { slack: { blocks: Array<Record<string, unknown>> } } };
    };
    expect(first.to).toBe(`user:${ADMIN_A}`);
    const actions = first.payload.channelData.slack.blocks.find(
      (block) => block.type === "actions",
    ) as {
      elements: Array<{ action_id: string; value: string }>;
    };
    const id = (result.details as { requestId: string }).requestId;
    expect(actions.elements.map((button) => [button.action_id, button.value])).toEqual([
      ["fi-admin-action:approve", `${id}:1`],
      ["fi-admin-action:hold", `${id}:1`],
      ["fi-admin-action:decline", `${id}:1`],
    ]);
    const saved = [...h.durable.namespaces.get("admin-actions")!.values()][0] as AdminActionRecord;
    expect(saved.slackPublications).toEqual([
      { slackUserId: ADMIN_A, channelId: dm(ADMIN_A), ts: "200.1" },
      { slackUserId: ADMIN_B, channelId: dm(ADMIN_B), ts: "200.2" },
    ]);
    expect(saved.origin).toEqual(origin);
  });

  it("retries without repeating a card a reviewer already has", async () => {
    const h = harness(null);
    h.sendPayload.mockRejectedValueOnce(new Error("slack down"));
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const result = await tool.execute("r", wiring);
    expect(result.details).toMatchObject({ status: "pending_approval" });
    let saved = [...h.durable.namespaces.get("admin-actions")!.values()][0] as AdminActionRecord;
    expect(saved.slackPublications?.map((entry) => entry.slackUserId)).toEqual([ADMIN_B]);
    h.sendPayload.mockClear();
    await publishAdminActionCard(h.api, saved);
    saved = (await loadAdminAction(h.api, saved.id))!;
    expect(h.sendPayload).toHaveBeenCalledTimes(1);
    expect((h.sendPayload.mock.calls[0]![0] as { to: string }).to).toBe(`user:${ADMIN_A}`);
    expect(saved.slackPublications?.map((entry) => entry.slackUserId).toSorted()).toEqual([
      ADMIN_A,
      ADMIN_B,
    ]);
    expect(h.updates).toHaveLength(1);
  });

  it("keeps a request nobody could be told about retryable, and recovers it by requestId", async () => {
    const h = harness(null);
    h.sendPayload.mockRejectedValue(new Error("slack down"));
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const first = await tool.execute("r", wiring);
    expect(first.details).toMatchObject({ status: "publication_pending", cardPosted: false });
    const requestId = (first.details as { requestId: string }).requestId;
    expect((await loadAdminAction(h.api, requestId))?.slackPublications).toBeUndefined();
    h.sendPayload.mockClear();
    h.sendPayload.mockImplementation(async (input: { to: string }) => ({
      messageId: "400.1",
      target: { kind: "channel", id: dm(input.to.slice(5)) },
    }));
    const again = await tool.execute("r2", { ...wiring, requestId });
    expect(again.details).toMatchObject({ requestId, status: "pending_approval" });
    expect((await loadAdminAction(h.api, requestId))?.slackPublications).toHaveLength(2);
  });
});

describe("Slack decision handler", () => {
  it("parses only the exact payload", () => {
    expect(parseSlackActionPayload("approve:ABC234:3")).toEqual({
      decision: "approve",
      requestId: "ABC234",
      revision: 3,
    });
    for (const bad of [
      "approve:abc234:3",
      "approve:ABC234:0",
      "delete:ABC234:1",
      "approve:ABC234",
      7,
    ]) {
      expect(parseSlackActionPayload(bad)).toBeUndefined();
    }
  });

  it("applies an approval for a verified administrator and updates every copy and the requester", async () => {
    const h = harness();
    const c = click(h, ADMIN_A, "approve:ABC234:1");
    await expect(c.result).resolves.toEqual({ handled: true });
    const after = await stored(h);
    expect(after).toMatchObject({
      status: "approved",
      revision: 2,
      decidedBy: `slack:${ADMIN_A}`,
      execution: { state: "not_executed" },
    });
    expect(h.authorizeBodies[0]).toEqual({
      channel: "slack",
      tenantOrgId: ORG,
      requestId: "ABC234",
      revision: 1,
      reviewerSlackUserId: ADMIN_A,
      requesterSlackUserId: REQUESTER,
    });
    expect(h.updates.map((update) => [update.channel, update.ts])).toEqual([
      [dm(ADMIN_A), "100.1"],
      [dm(ADMIN_B), "100.2"],
    ]);
    for (const update of h.updates) {
      expect(JSON.stringify(update.blocks)).not.toContain('"actions"');
      expect(String(update.text)).toContain(`Approved by <@${ADMIN_A}>`);
    }
    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "channel:C0CHANNEL1",
        threadId: THREAD,
        text: expect.stringContaining("approved"),
      }),
    );
    expect(c.reply).not.toHaveBeenCalled();
    expect(c.edit).toHaveBeenCalledTimes(1);
  });

  it("is refused when Fi does not name the clicker an administrator", async () => {
    const h = harness(record(), { admins: {} });
    const c = click(h, ADMIN_A, "approve:ABC234:1");
    await c.result;
    expect(c.reply).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("could not be verified") }),
    );
    expect((await stored(h)).status).toBe("pending");
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it("is refused when Fi names someone other than the clicker", async () => {
    const h = harness();
    vi.mocked(fetch).mockImplementationOnce(async () =>
      Response.json({ ok: true, orgId: ORG, slackUserId: ADMIN_B, role: "admin" }),
    );
    const c = click(h, ADMIN_A, "approve:ABC234:1");
    await c.result;
    expect(c.reply).toHaveBeenCalled();
    expect((await stored(h)).status).toBe("pending");
  });

  it("ignores a click that did not come from a card this request sent", async () => {
    const h = harness();
    const wrongMessage = click(h, ADMIN_A, "approve:ABC234:1", "999.9");
    await wrongMessage.result;
    const stranger = click(h, "UOTHER001", "approve:ABC234:1", "100.1");
    await stranger.result;
    for (const c of [wrongMessage, stranger]) {
      expect(c.reply).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining("unavailable") }),
      );
    }
    expect((await stored(h)).status).toBe("pending");
    expect(h.authorizeBodies).toHaveLength(0);
  });

  it("refuses a stale revision and an expired request", async () => {
    const h = harness(record({ revision: 3 }));
    const stale = click(h, ADMIN_A, "approve:ABC234:1");
    await stale.result;
    expect(stale.reply).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("changed or expired") }),
    );
    const expired = harness(record({ createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }));
    const late = click(expired, ADMIN_A, "approve:ABC234:1");
    await late.result;
    expect(late.reply).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("changed or expired") }),
    );
    expect((await stored(expired)).status).toBe("pending");
  });

  it("lets the first decision win; a second reviewer's click changes nothing", async () => {
    const h = harness();
    await click(h, ADMIN_A, "decline:ABC234:1").result;
    expect((await stored(h)).status).toBe("denied");
    h.sendText.mockClear();
    const second = click(h, ADMIN_B, "approve:ABC234:1");
    await second.result;
    expect(second.reply).toHaveBeenCalled();
    const after = await stored(h);
    expect(after.status).toBe("denied");
    expect(after.decidedBy).toBe(`slack:${ADMIN_A}`);
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it("holds, resumes and approves, with a fresh revision each time", async () => {
    const h = harness();
    await click(h, ADMIN_A, "hold:ABC234:1").result;
    expect(await stored(h)).toMatchObject({ status: "held", revision: 2 });
    const held = h.updates.at(-1)!;
    expect(JSON.stringify(held.blocks)).toContain("fi-admin-action:resume");
    expect(JSON.stringify(held.blocks)).not.toContain("fi-admin-action:approve");
    expect(h.sendText).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: expect.stringContaining("on hold") }),
    );
    // A held request cannot be approved directly.
    const direct = click(h, ADMIN_B, "approve:ABC234:2");
    await direct.result;
    expect(direct.reply).toHaveBeenCalled();
    expect((await stored(h)).status).toBe("held");
    await click(h, ADMIN_B, "resume:ABC234:2").result;
    expect(await stored(h)).toMatchObject({ status: "pending", revision: 3 });
    await click(h, ADMIN_A, "approve:ABC234:3").result;
    expect(await stored(h)).toMatchObject({
      status: "approved",
      revision: 4,
      decidedBy: `slack:${ADMIN_A}`,
    });
  });

  it("releases an approved wire link only to the requester's conversation, matching the reviewer's own identity", async () => {
    const preparedWiring = {
      companyId: "company-a",
      companyName: "Company A",
      recipientEmail: "other@example.test",
    };
    const h = harness(record({ task: "company_wiring_share", preparedWiring }));
    const base = vi.mocked(fetch).getMockImplementation()!;
    const delegationBodies: Array<Record<string, unknown>> = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/openclaw-user-delegation") && typeof init?.body === "string") {
        delegationBodies.push(JSON.parse(init.body));
      }
      if (url.includes("book.payment-instruction.show")) {
        return Response.json({
          ok: true,
          result: {
            ownerKind: "company",
            ownerId: "company-a",
            defaults: [
              {
                purpose: "investment_funding",
                instructionId: "instruction-a",
                verificationStatus: "verified",
                effectiveTo: null,
              },
            ],
          },
        });
      }
      if (url.includes("book.payment-instruction.share")) {
        return Response.json({
          ok: true,
          result: {
            applied: true,
            companyId: "company-a",
            recipientEmail: preparedWiring.recipientEmail,
            instruction: { instructionVersionId: "instruction-a" },
            url: "https://fi.example.test/fi/s/code",
            expiresAt: "2099-12-01T00:00:00Z",
          },
        });
      }
      return base(input, init);
    });
    await click(h, ADMIN_A, "approve:ABC234:1").result;
    expect(delegationBodies[0]).toMatchObject({
      requesterSenderId: ADMIN_A,
      agentId: "cellect-fi-admin",
    });
    const after = await stored(h);
    expect(after.execution).toMatchObject({ state: "done", wiringDelivered: true });
    const requesterText = h.sendText.mock.calls.map((call) => JSON.stringify(call[0])).join("");
    expect(requesterText).toContain("https://fi.example.test/fi/s/code");
    expect(JSON.stringify(h.updates)).not.toContain("fi/s/code");
  });
});
