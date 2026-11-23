import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareAdminActionOrigin, publishAdminActionCard } from "./admin-action-card.js";
import type { SlackAdminOrigin } from "./admin-action-origin.js";
import { handleSlackAdminActionClick } from "./admin-action-slack-handler.js";
import {
  fetchSlackReviewers,
  parseSlackActionPayload,
  resolveReviewAccountId,
} from "./admin-action-slack.js";
import {
  createRequestAdminActionTool,
  decideAdminApproval,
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
  bindings: [
    { agentId: "cellect-fi-user", match: { channel: "slack", accountId: "fi-user" } },
    { agentId: "cellect-fi-admin", match: { channel: "slack", accountId: "fi-admin" } },
  ],
  channels: {
    slack: {
      accounts: { "fi-user": { botToken: "xoxb-user" }, "fi-admin": { botToken: "xoxb-admin" } },
    },
  },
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
  slackReviewAccountId: "fi-admin",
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
  /** Slack channels whose chat.update fails. */
  failUpdates: string[];
};

function harness(initial: AdminActionRecord | null = record(), fi: Partial<Fi> = {}) {
  const state: Fi = {
    reviewers: [ADMIN_A, ADMIN_B],
    admins: {
      [ADMIN_A]: { email: "a@example.test", role: "admin" },
      [ADMIN_B]: { email: "b@example.test", role: "owner" },
    },
    failUpdates: [],
    ...fi,
  };
  const durable = approvalStores(initial ? { [initial.id]: initial } : {});
  let counter = 0;
  const sendPayload = vi.fn(async (input: { to: string }) => {
    counter += 1;
    return { messageId: `200.${counter}`, target: { kind: "channel", id: dm(input.to.slice(5)) } };
  });
  const sendText = vi.fn(async (input: { to: string }) => ({
    messageId: "300.1",
    ...(input.to.startsWith("user:")
      ? { target: { kind: "channel", id: dm(input.to.slice(5)) } }
      : {}),
  }));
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
        updates.push({ ...body, token: new Headers(init?.headers).get("authorization") });
        return state.failUpdates.includes(body.channel)
          ? Response.json({ ok: false, error: "cant_update_message" })
          : Response.json({ ok: true });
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
  onAccount = "fi-admin",
) {
  const spies: Click = { reply: vi.fn(async () => {}), edit: vi.fn(async () => {}) };
  const result = handleSlackAdminActionClick(h.api, {
    accountId: onAccount,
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
    for (const call of h.sendPayload.mock.calls) {
      expect((call[0] as unknown as { accountId: string }).accountId).toBe("fi-admin");
    }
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
    expect(saved.slackReviewAccountId).toBe("fi-admin");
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
        text: expect.stringContaining("Approved"),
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
      expect.objectContaining({ text: expect.stringContaining("On hold") }),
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

  const preparedWiring = {
    companyId: "company-a",
    companyName: "Company A",
    recipientEmail: "other@example.test",
  };
  /** Fi's wire-instruction routes, layered over the harness's. */
  function wiringFi(
    h: ReturnType<typeof harness>,
    delegationBodies: Array<Record<string, unknown>> = [],
  ) {
    const base = vi.mocked(fetch).getMockImplementation()!;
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
    return h;
  }
  const textsTo = (h: ReturnType<typeof harness>, to: string) =>
    h.sendText.mock.calls
      .map((call) => call[0] as unknown as { to: string; text: string })
      .filter((input) => input.to === to);

  it("sends an approved wire link only to the requester's own DM, with a bare note in a channel thread", async () => {
    const delegationBodies: Array<Record<string, unknown>> = [];
    const h = wiringFi(
      harness(record({ task: "company_wiring_share", preparedWiring })),
      delegationBodies,
    );
    await click(h, ADMIN_A, "approve:ABC234:1").result;
    expect(delegationBodies[0]).toMatchObject({
      requesterSenderId: ADMIN_A,
      agentId: "cellect-fi-admin",
    });
    expect((await stored(h)).execution).toMatchObject({ state: "done", wiringDelivered: true });
    const [privately] = textsTo(h, `user:${REQUESTER}`);
    expect(privately!.text).toContain("https://fi.example.test/fi/s/code");
    expect(privately!.text).toContain("other@example.test");
    // Requester-facing messages stay on the requester's own bot; cards edit with the admin bot.
    for (const call of h.sendText.mock.calls) {
      expect((call[0] as unknown as { accountId: string }).accountId).toBe("fi-user");
    }
    expect(h.updates.every((update) => update.token === "Bearer xoxb-admin")).toBe(true);
    const [thread] = textsTo(h, "channel:C0CHANNEL1");
    expect(thread!.text).toContain("I sent the details to");
    for (const hidden of ["fi/s/code", "other@example.test", "Company A"]) {
      expect(thread!.text).not.toContain(hidden);
    }
    expect(JSON.stringify(h.updates)).not.toContain("fi/s/code");
  });

  it("still sends the details through the private DM when the request came from that DM", async () => {
    const dmOrigin = { ...origin, channelId: dm(REQUESTER) } as SlackAdminOrigin;
    delete (dmOrigin as { threadTs?: string }).threadTs;
    const h = wiringFi(
      harness(record({ task: "company_wiring_share", preparedWiring, origin: dmOrigin })),
    );
    await click(h, ADMIN_A, "approve:ABC234:1").result;
    const [privately] = textsTo(h, `user:${REQUESTER}`);
    expect(privately!.text).toContain("https://fi.example.test/fi/s/code");
    expect(JSON.stringify(textsTo(h, `channel:${dm(REQUESTER)}`))).not.toContain("fi/s/code");
  });

  it("names neither company nor recipient in a channel thread when a wiring request is held or declined", async () => {
    const h = harness(record({ task: "company_wiring_share", preparedWiring }));
    await click(h, ADMIN_A, "hold:ABC234:1").result;
    await click(h, ADMIN_B, "decline:ABC234:2").result;
    const posts = textsTo(h, "channel:C0CHANNEL1");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.text).toContain("On hold");
    expect(posts[1]!.text).toContain("Declined");
    for (const post of posts) {
      for (const hidden of ["Company A", "other@example.test", "company-a"]) {
        expect(post.text).not.toContain(hidden);
      }
    }
  });

  it("does not mark the link delivered when the private DM fails, and retries it by requestId", async () => {
    const h = wiringFi(harness(record({ task: "company_wiring_share", preparedWiring })));
    const normal = h.sendText.getMockImplementation()!;
    h.sendText.mockImplementation(async (input: { to: string }) => {
      if (input.to.startsWith("user:")) {
        throw new Error("slack down");
      }
      return normal(input);
    });
    await click(h, ADMIN_A, "approve:ABC234:1").result;
    const failed = await stored(h);
    expect(failed.status).toBe("approved");
    expect(failed.execution?.wiringDelivered).toBeFalsy();
    expect(JSON.stringify(textsTo(h, "channel:C0CHANNEL1"))).not.toContain("fi/s/code");
    h.sendText.mockImplementation(normal);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const again = await tool.execute("recover", {
      task: "company_wiring_share",
      companyId: "company-a",
      recipientEmail: "other@example.test",
      requestId: "ABC234",
    });
    expect(again.details).toMatchObject({ status: "done" });
    expect((await stored(h)).execution?.wiringDelivered).toBe(true);
    expect(textsTo(h, `user:${REQUESTER}`)[0]!.text).toContain("fi/s/code");
  });
});

describe("Slack publication races and refusals", () => {
  const wiring = {
    task: "company_wiring_share",
    companyId: "company-a",
    recipientEmail: "other@example.test",
  };

  it("stops sending and reports the real state when a reviewer decides during publication", async () => {
    const h = harness(null, { reviewers: [ADMIN_A, ADMIN_B, "UADM00003"] });
    const store = h.durable.namespaces.get("admin-actions")!;
    let sends = 0;
    h.sendPayload.mockImplementation(async (input: { to: string }) => {
      sends += 1;
      if (sends === 2) {
        const [saved] = [...store.values()] as AdminActionRecord[];
        store.set(saved!.id, {
          ...saved!,
          status: "denied",
          revision: 2,
          decidedBy: `slack:${ADMIN_A}`,
        });
      }
      return { messageId: `200.${sends}`, target: { kind: "channel", id: dm(input.to.slice(5)) } };
    });
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const result = await tool.execute("r", wiring);
    expect(h.sendPayload).toHaveBeenCalledTimes(2);
    expect(result.details).toMatchObject({
      status: "declined",
      tellRequester: expect.stringContaining("decided this request while it was being sent"),
    });
    const edited = h.updates.find((update) => update.channel === dm(ADMIN_B));
    expect(edited?.ts).toBe("200.2");
    expect(JSON.stringify(edited?.blocks)).not.toContain('"actions"');
    expect(String(edited?.text)).toContain("Declined");
  });

  it("refreshes a stale click's card to its real state and words the refusal for Slack", async () => {
    const decided = harness(
      record({ status: "denied", revision: 2, decidedBy: `slack:${ADMIN_B}` }),
    );
    const stale = click(decided, ADMIN_A, "approve:ABC234:1");
    await stale.result;
    expect(stale.reply).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("Check the updated card") }),
    );
    expect(JSON.stringify(stale.reply.mock.calls)).not.toContain("Refresh the conversation");
    const refreshed = stale.edit.mock.calls[0]![0] as { text: string; blocks: unknown[] };
    expect(refreshed.text).toContain("Declined");
    expect(JSON.stringify(refreshed.blocks)).not.toContain('"actions"');
    const expired = harness(record({ createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }));
    const late = click(expired, ADMIN_A, "approve:ABC234:1");
    await late.result;
    expect(String((late.edit.mock.calls[0]![0] as { text: string }).text)).toContain("Expired");
    expect(
      JSON.stringify((late.edit.mock.calls[0]![0] as { blocks: unknown[] }).blocks),
    ).not.toContain('"actions"');
  });

  it("refuses a live button whose copy could not be updated, then refreshes that card", async () => {
    const h = harness(record(), { failUpdates: [dm(ADMIN_B)] });
    await click(h, ADMIN_A, "decline:ABC234:1").result;
    expect(h.updates.some((update) => update.channel === dm(ADMIN_B))).toBe(true);
    const second = click(h, ADMIN_B, "approve:ABC234:1");
    await second.result;
    expect(second.reply).toHaveBeenCalled();
    expect((await stored(h)).status).toBe("denied");
    expect(String((second.edit.mock.calls[0]![0] as { text: string }).text)).toContain("Declined");
  });

  it("escapes requester-controlled text in the outcome posted to the requester", async () => {
    const h = harness(
      record({
        fields: { displayName: "<!channel> <https://x|y>", roomName: "Room" },
      }),
    );
    await click(h, ADMIN_A, "hold:ABC234:1").result;
    const [post] = h.sendText.mock.calls.map((call) => call[0] as unknown as { text: string });
    expect(post!.text).toContain(`<@${REQUESTER}>`);
    expect(post!.text).toContain("&lt;!channel&gt; &lt;https://x|y&gt;");
    expect(post!.text).not.toContain("<!channel>");
    expect(post!.text).not.toContain("<https://x|y>");
  });

  it("warns, without ids, when Fi's reviewer list reaches the cap", async () => {
    const reviewers = Array.from({ length: 25 }, (_, i) => `U${String(i).padStart(8, "0")}`);
    const h = harness(null, { reviewers });
    const warn = vi.fn();
    const config = resolveFiUserPluginConfig(cfg.plugins.entries["fi-user"].config);
    expect(await fetchSlackReviewers(config, warn)).toHaveLength(25);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/cap of 25/);
    expect(String(warn.mock.calls[0]![0])).not.toContain("U00000000");
    expect(h.api).toBeDefined();
  });

  it("points a typed legacy approval at the private card without public detail", async () => {
    const h = harness(
      record({
        sessionKey: toolContext().sessionKey,
        delivery: { channel: "slack", to: "C0CHANNEL1" },
      }),
    );
    const config = cfg.plugins.entries["fi-user"].config as Record<string, unknown>;
    config.adminApprovers = [ADMIN_A];
    try {
      await decideAdminApproval(
        h.api,
        {
          content: "approve ABC234",
          senderId: ADMIN_A,
          senderAuthentication: "verified",
          sessionKey: toolContext().sessionKey,
        },
        { channelId: "slack" },
      );
    } finally {
      delete config.adminApprovers;
    }
    const [note] = h.sendText.mock.calls.map((call) => call[0] as unknown as { text: string });
    expect(note!.text).toContain("private card sent to administrators in Slack");
    expect(note!.text).not.toContain("Fi conversation");
    expect((await stored(h)).status).toBe("pending");
  });
});

describe("Slack notices for requests nobody can approve", () => {
  const request = {
    task: "esign_change_recipient",
    project: "559-first",
    submissionId: 124,
    currentSignerEmail: "old@example.com",
    newSignerEmail: "new@example.com",
    reason: "Signer asked for a different address",
  };

  it("tells each administrator privately, without buttons, and stores nothing", async () => {
    const h = harness(null);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const result = await tool.execute("n", request);
    expect(result.details).toMatchObject({
      status: "not_executable",
      administratorsNotified: 2,
      tellRequester: expect.stringContaining("Nothing was executed"),
    });
    const sent = h.sendText.mock.calls.map(
      (call) => call[0] as unknown as { to: string; text: string },
    );
    expect(sent.map((input) => input.to)).toEqual([`user:${ADMIN_A}`, `user:${ADMIN_B}`]);
    for (const input of sent) {
      expect((input as unknown as { accountId: string }).accountId).toBe("fi-admin");
    }
    expect(sent[0]!.text).toContain(`<@${REQUESTER}>`);
    expect(sent[0]!.text).toContain("Change an e-sign recipient");
    expect(sent[0]!.text).toContain("559-first");
    expect(sent[0]!.text).toContain("Admin agent");
    expect(h.sendPayload).not.toHaveBeenCalled();
    expect([...h.durable.namespaces.get("admin-actions")!.values()]).toHaveLength(0);
  });

  it("says so when there is no administrator to tell", async () => {
    const h = harness(null, { reviewers: [] });
    const tool = createRequestAdminActionTool(h.api, toolContext());
    await expect(tool.execute("n", request)).rejects.toThrow(/No administrator can receive/);
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

describe("Slack notice limits and rendering", () => {
  const request = (description: string) => ({
    task: "document_outside_grants",
    project: "559-first",
    description,
  });

  it("sends the same notice once, lets a different one through, and caps a requester at five an hour", async () => {
    const h = harness(null);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const first = await tool.execute("n1", request("Need the Q3 lender package"));
    expect(first.details).toMatchObject({ administratorsNotified: 2 });
    h.sendText.mockClear();
    const repeat = await tool.execute("n2", request("need the  Q3 lender package"));
    expect(repeat.details).toMatchObject({
      administratorsNotified: 0,
      tellRequester: expect.stringContaining("already notified"),
    });
    expect(h.sendText).not.toHaveBeenCalled();
    const different = await tool.execute("n3", request("A different document entirely"));
    expect(different.details).toMatchObject({ administratorsNotified: 2 });
    for (const n of [4, 5]) {
      const more = await tool.execute(`n${n}`, request(`Another document ${n}`));
      expect(more.details).toMatchObject({ administratorsNotified: 2 });
    }
    // Five distinct notices have gone out; the sixth is suppressed.
    const fifth = await tool.execute("n6", request("Fifth distinct document"));
    expect(fifth.details).toMatchObject({ administratorsNotified: 2 });
    h.sendText.mockClear();
    const sixth = await tool.execute("n7", request("A sixth distinct document"));
    expect(sixth.details).toMatchObject({
      administratorsNotified: 0,
      tellRequester: expect.stringContaining("Too many administrator notices"),
    });
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it("does not count or remember a notice nobody received, so a retry sends again", async () => {
    const h = harness(null);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    const normal = h.sendText.getMockImplementation()!;
    h.sendText.mockRejectedValue(new Error("slack down"));
    await expect(tool.execute("n1", request("Need the lender package"))).rejects.toThrow(
      /could not be notified/,
    );
    h.sendText.mockImplementation(normal);
    const retry = await tool.execute("n2", request("Need the lender package"));
    expect(retry.details).toMatchObject({ administratorsNotified: 2 });
  });

  it("renders the requester's description in a code block, so Slack links and formats nothing", async () => {
    const h = harness(null);
    const tool = createRequestAdminActionTool(h.api, toolContext());
    await tool.execute(
      "n",
      request(
        "see https://evil.example/x and *bold* ``` <!here> ````` *bold* https://evil.example/y",
      ),
    );
    const [first] = h.sendText.mock.calls.map((call) => call[0] as unknown as { text: string });
    expect(first!.text).toContain(
      "```\nProject: 559-first What: see https://evil.example/x and *bold* ''' &lt;!here&gt; ''''' *bold* https://evil.example/y\n```",
    );
    expect(first!.text.match(/```/g)).toHaveLength(2);
  });
});

describe("Slack publication supersession", () => {
  it("edits a just-sent card to a neutral state when it cannot be recorded", async () => {
    const h = harness(null, { reviewers: [ADMIN_A, ADMIN_B] });
    const store = h.durable.namespaces.get("admin-actions")!;
    const realGet = store.get.bind(store);
    let sends = 0;
    let gets = -1;
    // The reload after a failed record update reads twice per observe, once per lookup.
    store.get = (key: string) => {
      const value = realGet(key) as AdminActionRecord | undefined;
      if (gets >= 0 && value) {
        gets += 1;
        if (gets === 6) {
          return { ...value, revision: (value.revision ?? 1) + 5 };
        }
      }
      return value;
    };
    h.sendPayload.mockImplementation(async (input: { to: string }) => {
      sends += 1;
      if (sends === 2) {
        const [saved] = [...store.values()] as AdminActionRecord[];
        store.set(saved!.id, { ...saved!, status: "held", revision: 2 });
        gets = 0;
      }
      return { messageId: `200.${sends}`, target: { kind: "channel", id: dm(input.to.slice(5)) } };
    });
    const tool = createRequestAdminActionTool(h.api, toolContext());
    await tool.execute("r", {
      task: "company_wiring_share",
      companyId: "company-a",
      recipientEmail: "other@example.test",
    });
    const edited = h.updates.find(
      (update) => update.channel === dm(ADMIN_B) && update.ts === "200.2",
    );
    expect(String(edited?.text)).toContain("out of date");
    expect(JSON.stringify(edited?.blocks)).not.toContain('"actions"');
  });
});

describe("Slack reviewer account", () => {
  it("accepts a click that arrives on the admin account and refuses the same click on the user account", async () => {
    const h = harness();
    const wrong = click(h, ADMIN_A, "approve:ABC234:1", "100.1", "fi-user");
    await wrong.result;
    expect(wrong.reply).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("unavailable") }),
    );
    expect((await stored(h)).status).toBe("pending");
    expect(h.authorizeBodies).toHaveLength(0);
    await click(h, ADMIN_A, "approve:ABC234:1").result;
    expect(await stored(h)).toMatchObject({ status: "approved", decidedBy: `slack:${ADMIN_A}` });
  });

  it("treats a record stored without a reviewer account as the origin's", async () => {
    const legacy = record();
    delete legacy.slackReviewAccountId;
    const h = harness(legacy);
    await click(h, ADMIN_A, "approve:ABC234:1", "100.1", "fi-user").result;
    expect((await stored(h)).status).toBe("approved");
  });

  it("fails closed, sending nothing, without a usable admin Slack account", async () => {
    const slack = cfg.channels.slack as {
      accounts: Record<string, { botToken?: string; enabled?: boolean }>;
    };
    const admin = slack.accounts["fi-admin"]!;
    const bindings = cfg.bindings.slice();
    const wiring = {
      task: "company_wiring_share",
      companyId: "company-a",
      recipientEmail: "other@example.test",
    };
    const broken: Array<[string, () => void]> = [
      ["unbound", () => cfg.bindings.splice(1, 1)],
      ["tokenless", () => delete admin.botToken],
      ["disabled", () => (admin.enabled = false)],
    ];
    for (const [, breakIt] of broken) {
      const h = harness(null);
      breakIt();
      try {
        const tool = createRequestAdminActionTool(h.api, toolContext());
        await expect(tool.execute("r", wiring)).rejects.toThrow(/administrators' Slack account/);
        await expect(
          tool.execute("n", { task: "document_outside_grants", project: "p", description: "d" }),
        ).rejects.toThrow(/administrators' Slack account/);
        expect(h.sendPayload).not.toHaveBeenCalled();
        expect(h.sendText).not.toHaveBeenCalled();
        expect([...h.durable.namespaces.get("admin-actions")!.values()]).toHaveLength(0);
      } finally {
        cfg.bindings.splice(0, cfg.bindings.length, ...bindings);
        admin.botToken = "xoxb-admin";
        delete admin.enabled;
      }
    }
  });
});

describe("Slack reviewer account by workspace", () => {
  const team = "T09JRQ3FS91";
  const account = { botToken: "xoxb-x" };
  const prodBindings = [
    { agentId: "cellect-fi-user", match: { channel: "slack", accountId: "fi-user", teamId: team } },
    {
      agentId: "cellect-fi-admin",
      match: { channel: "slack", accountId: "fi-admin", teamId: team },
    },
    { agentId: "cellect-fi-user", match: { channel: "slack", accountId: "*" } },
  ];
  it("matches a lower-cased team id", () => {
    expect(resolveReviewAccountId(apiFor(prodBindings), team.toLowerCase())).toBe("fi-admin");
    expect(() => resolveReviewAccountId(apiFor(prodBindings), "tother0001")).toThrow();
  });

  const apiFor = (bindings: unknown[]) => {
    const config = {
      bindings,
      plugins: { entries: { "fi-user": { config: { adminAgentId: "cellect-fi-admin" } } } },
      channels: {
        slack: {
          accounts: {
            "fi-user": account,
            "fi-admin": account,
            "fi-admin-2": account,
            "cellect-main": { ...account, enabled: false },
            default: {},
          },
        },
      },
    };
    return {
      runtime: { config: { current: () => config } },
      config,
    } as unknown as OpenClawPluginApi;
  };

  it("accepts the production shape: team-scoped entries with no type field", () => {
    const api = apiFor(prodBindings);
    expect(resolveReviewAccountId(api, team)).toBe("fi-admin");
    expect(resolveReviewAccountId(api)).toBe("fi-admin");
  });

  it("picks the binding for the request's own workspace among several", () => {
    const api = apiFor([
      ...prodBindings,
      {
        agentId: "cellect-fi-admin",
        match: { channel: "slack", accountId: "fi-admin-2", teamId: "T2SECOND01" },
      },
    ]);
    expect(resolveReviewAccountId(api, team)).toBe("fi-admin");
    expect(resolveReviewAccountId(api, "T2SECOND01")).toBe("fi-admin-2");
    expect(() => resolveReviewAccountId(api)).toThrow(/administrators' Slack account/);
  });

  it("fails closed when no admin binding belongs to the request's workspace", () => {
    expect(() => resolveReviewAccountId(apiFor(prodBindings), "TOTHER0001")).toThrow(
      /administrators' Slack account/,
    );
  });

  it("still ignores a peer- or guild-scoped admin binding", () => {
    const api = apiFor([
      {
        agentId: "cellect-fi-admin",
        match: { channel: "slack", accountId: "fi-admin", peer: { kind: "direct", id: "U1" } },
      },
    ]);
    expect(() => resolveReviewAccountId(api, team)).toThrow(/administrators' Slack account/);
  });
});
