import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { exchange, lookupDelegation, delegatedFetch } = vi.hoisted(() => ({
  exchange: vi.fn(),
  lookupDelegation: vi.fn(),
  delegatedFetch: vi.fn(),
}));
vi.mock("./fi-delegation.js", async (original) => ({
  ...(await original<typeof import("./fi-delegation.js")>()),
  exchange,
  lookupDelegation,
  delegatedFetch,
  readFiResponse: (r: Response) => r.json(),
}));
import {
  adminDeskMatrixRequester,
  exchangeDesk,
  resetAdminDeskRoomRefusals,
} from "./desk-admin-main.js";
import { createFiUserApiTool } from "./fi-api-tool.js";
import {
  createMailItemsTool,
  mailItemsPrivateRoomId,
  offersMailItemsTool,
} from "./mail-items-tool.js";
import { registerPersonalAgentContext } from "./personal-agent-context.js";
import { createPersonalAgentTools } from "./personal-agent-tools.js";
import type { ProvenRequester } from "./requester-proof.js";

const api = {} as OpenClawPluginApi;
const ROOM = "!admin-main:example.test";
const connection = {
  baseUrl: "https://fi.example.test",
  brokerTokenEnv: "TOKEN",
  tenantOrgId: "org-a",
};
const matrixProof: ProvenRequester = {
  connection: connection as ProvenRequester["connection"],
  body: { requesterMatrixUserId: "@owner:example.test" },
  turn: {
    roomId: ROOM,
    eventId: "$turn",
    senderId: "@owner:example.test",
  } as ProvenRequester["turn"],
};
const slackProof: ProvenRequester = {
  connection: connection as ProvenRequester["connection"],
  body: { requesterSenderId: "U0OWNER01" },
};
const adminTurn = (overrides: Partial<OpenClawPluginToolContext> = {}): OpenClawPluginToolContext =>
  ({
    agentId: "cellect-fi-admin",
    runId: "run-1",
    sessionKey: `agent:cellect-fi-admin:matrix:channel:${ROOM}`,
    messageChannel: "matrix",
    requesterSenderId: "@owner:example.test",
    nativeChannelId: ROOM,
    deliveryContext: { channel: "matrix", to: `room:${ROOM}` },
    ...overrides,
  }) as OpenClawPluginToolContext;
const delegation = {
  user: { email: "owner@example.test", orgSlug: "shape" },
  fi: { token: "t", expiresAt: 4_000_000_000 },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetAdminDeskRoomRefusals();
  lookupDelegation.mockResolvedValue(delegation);
  exchange.mockResolvedValue({ config: {}, delegation });
  delegatedFetch.mockImplementation(async () => Response.json({ ok: true }));
});

describe("the admin agent in an owner's or admin's admin-tier Desk Main (owner decision 2026-12-01)", () => {
  it("has a Desk requester only on an admin-agent turn whose run proved a Matrix sender", () => {
    expect(adminDeskMatrixRequester(adminTurn(), () => matrixProof)).toBe(matrixProof);
    expect(adminDeskMatrixRequester(adminTurn(), () => slackProof)).toBeUndefined();
    expect(adminDeskMatrixRequester(adminTurn(), () => undefined)).toBeUndefined();
    expect(
      adminDeskMatrixRequester(adminTurn({ agentId: "cellect-fi-user" }), () => matrixProof),
    ).toBeUndefined();
    expect(adminDeskMatrixRequester(adminTurn(), undefined)).toBeUndefined();
  });

  it("offers Desk and mail tools only in a Matrix room of such a turn, never Slack or a shadow run", () => {
    expect(mailItemsPrivateRoomId(adminTurn(), () => matrixProof)).toBe(ROOM);
    expect(offersMailItemsTool(adminTurn(), () => slackProof)).toBe(false);
    expect(offersMailItemsTool(adminTurn({ messageChannel: "slack" }), () => matrixProof)).toBe(
      false,
    );
    expect(
      offersMailItemsTool(
        adminTurn({ sessionKey: `agent:cellect-fi-admin:hook:fi-shadow:${"a".repeat(40)}` }),
        () => matrixProof,
      ),
    ).toBe(false);
    expect(
      offersMailItemsTool(
        adminTurn({ deliveryContext: { channel: "matrix", to: "room:!other:example.test" } }),
        () => matrixProof,
      ),
    ).toBe(false);
    // Without the admin proof the user agent's own requester rule applies, which never admits the admin agent.
    expect(offersMailItemsTool(adminTurn())).toBe(false);
    expect(createPersonalAgentTools(api, adminTurn(), () => slackProof)).toEqual([]);
  });

  it("asks Fi for an admin token bound to this room, which Fi issues only for the person's own admin-tier Main", async () => {
    await exchangeDesk(api, adminTurn(), ROOM, () => matrixProof);
    expect(lookupDelegation).toHaveBeenCalledWith(
      connection,
      matrixProof.body,
      expect.objectContaining({
        agentId: "cellect-fi-admin",
        privateConversation: { roomId: ROOM },
        turn: matrixProof.turn,
      }),
    );
    expect(exchange).not.toHaveBeenCalled();
    await expect(exchangeDesk(api, adminTurn(), undefined, () => matrixProof)).rejects.toThrow(
      "private Desk",
    );
    await expect(exchangeDesk(api, adminTurn(), ROOM, () => slackProof)).rejects.toThrow(
      "private Desk",
    );
    lookupDelegation.mockResolvedValueOnce(null);
    await expect(exchangeDesk(api, adminTurn(), ROOM, () => matrixProof)).rejects.toThrow(
      "not linked",
    );
    // The user agent keeps its own exchange.
    await exchangeDesk(api, adminTurn({ agentId: "cellect-fi-user" }), ROOM);
    expect(exchange).toHaveBeenCalledWith(api, expect.anything(), {
      privateConversation: { roomId: ROOM },
    });
  });

  it("acts on the person's own mail items and Desk with that token", async () => {
    await createMailItemsTool(api, adminTurn(), () => matrixProof).execute("1", { action: "list" });
    expect(delegatedFetch.mock.calls[0]![2]).toBe("/api/shape/mail-agent/items");
    const handoff = createPersonalAgentTools(api, adminTurn(), () => matrixProof).find(
      (t) => t.name === "desk_handoff",
    )!;
    await handoff.execute("2", {
      action: "start",
      input: { task: "wilson-booking", title: "W", message: "Book", fromRoom: "!x:example.test" },
    });
    expect(delegatedFetch.mock.calls[1]![2]).toBe("/api/shape/desk/handoff");
    expect(JSON.parse(delegatedFetch.mock.calls[1]![3].body).input).toMatchObject({
      fromRoom: ROOM,
      actor: "owner@example.test",
    });
    expect(lookupDelegation).toHaveBeenCalledTimes(2);
    expect(
      lookupDelegation.mock.calls.every(
        (call) =>
          call[2].agentId === "cellect-fi-admin" && call[2].privateConversation.roomId === ROOM,
      ),
    ).toBe(true);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("allows general Fi GET reads on the admin agent without privateConversation while keeping mail-agent private", async () => {
    const tool = createFiUserApiTool(api, adminTurn(), () => matrixProof);
    const schemaText = JSON.stringify(tool.parameters);
    expect(schemaText).toContain("documents/search");
    expect(schemaText).toContain("nav/search");
    expect(schemaText).toContain("fi-view/context");
    expect(tool.description).toContain("mail-agent/...");

    // General read-only GET route outside Desk Main mints a regular admin delegation (no privateConversation).
    delegatedFetch.mockImplementationOnce(async () => Response.json({ budget: [] }));
    await tool.execute("1", { path: "shape-project/budget/text" });
    expect(lookupDelegation).toHaveBeenCalledTimes(1);
    expect(lookupDelegation).toHaveBeenCalledWith(
      connection,
      matrixProof.body,
      expect.objectContaining({
        agentId: "cellect-fi-admin",
        turn: matrixProof.turn,
      }),
    );
    expect(lookupDelegation.mock.calls[0]![2]).not.toHaveProperty("privateConversation");
    expect(delegatedFetch.mock.calls[0]![2]).toBe("/api/shape/shape-project/budget/text");

    // Personal mail-agent/... read strictly requires privateConversation bound to the requester's Desk Main.
    delegatedFetch.mockImplementationOnce(async () => Response.json({ items: [] }));
    await tool.execute("2", { path: "mail-agent/items" });
    expect(lookupDelegation).toHaveBeenCalledTimes(2);
    expect(lookupDelegation).toHaveBeenLastCalledWith(
      connection,
      matrixProof.body,
      expect.objectContaining({
        agentId: "cellect-fi-admin",
        privateConversation: { roomId: ROOM },
      }),
    );

    // After Fi says the room is not the person's admin Main, mail-agent/... is refused
    // while general Fi GET reads continue to work.
    lookupDelegation.mockRejectedValueOnce(new Error("Fi user delegation failed (403)"));
    await expect(tool.execute("3", { path: "mail-agent/items" })).rejects.toThrow(
      "Desk tools are only available in your private Desk Main conversation",
    );
    await expect(tool.execute("4", { path: "mail-agent/items" })).rejects.toThrow("private Desk");
    delegatedFetch.mockImplementationOnce(async () => Response.json({ results: [] }));
    await tool.execute("5", { path: "documents/search", query: { q: "CO-008" } });
    expect(delegatedFetch.mock.calls[2]![2]).toBe("/api/shape/documents/search?q=CO-008");
  });

  it("gives the admin agent Desk's rules in its Main through the same proven requester", async () => {
    let hook: (...args: unknown[]) => Promise<unknown> = async () => undefined;
    const on = (_name: string, fn: typeof hook) => {
      hook = fn;
    };
    registerPersonalAgentContext({ on } as unknown as OpenClawPluginApi, () => () => matrixProof);
    delegatedFetch.mockImplementationOnce(async () =>
      Response.json({ enabled: false, instructions: "Desk rules." }),
    );
    const authority = { allows: () => true, assertActive: vi.fn() };
    const turn = {
      agentId: "cellect-fi-admin",
      runId: "run-1",
      sessionKey: `agent:cellect-fi-admin:matrix:channel:${ROOM}`,
      senderId: "@owner:example.test",
      channel: "matrix",
      chatId: ROOM,
      accountId: "fiadminprod",
      toolAuthority: authority,
    };
    expect(await hook({}, turn)).toEqual({ prependContext: "Desk rules." });
    expect(lookupDelegation).toHaveBeenCalledWith(
      connection,
      matrixProof.body,
      expect.objectContaining({
        agentId: "cellect-fi-admin",
        privateConversation: { roomId: ROOM },
      }),
    );
    // Registered without the admin proof, the admin agent gets nothing.
    registerPersonalAgentContext({ on } as unknown as OpenClawPluginApi);
    lookupDelegation.mockClear();
    expect(await hook({}, turn)).toBeUndefined();
    expect(lookupDelegation).not.toHaveBeenCalled();
  });
  it("never asks for a private token for a room other than its turn's, nor beside a review attestation", async () => {
    const elsewhere = () => ({
      ...matrixProof,
      turn: { ...matrixProof.turn!, roomId: "!other:example.test" },
    });
    await expect(exchangeDesk(api, adminTurn(), ROOM, elsewhere)).rejects.toThrow("private Desk");
    expect(lookupDelegation).not.toHaveBeenCalled();
    const review = adminTurn({
      sessionKey: `agent:cellect-fi-admin:hook:fi-review:${"a".repeat(40)}`,
      hookRequesterAttestation: `pra:job-1:${"B".repeat(43)}`,
    });
    expect(mailItemsPrivateRoomId(review, () => matrixProof)).toBe(ROOM);
    const list = createPersonalAgentTools(api, review, () => matrixProof).find(
      (t) => t.name === "desk_work_items",
    )!;
    await expect(list.execute("1", { action: "list", input: {} })).rejects.toThrow("review run");
    expect(lookupDelegation).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
  });

  it("stops offering Desk tools in a room Fi said is not the person's admin Main, for a minute", async () => {
    lookupDelegation.mockRejectedValueOnce(new Error("Fi user delegation failed (403)"));
    await expect(exchangeDesk(api, adminTurn(), ROOM, () => matrixProof)).rejects.toThrow(
      "Desk tools are only available in your private Desk Main conversation, not in task or email-bridged threads.",
    );
    expect(offersMailItemsTool(adminTurn(), () => matrixProof)).toBe(false);
    expect(createPersonalAgentTools(api, adminTurn(), () => matrixProof)).toEqual([]);
    await expect(exchangeDesk(api, adminTurn(), ROOM, () => matrixProof)).rejects.toThrow(
      "private Desk",
    );
    expect(lookupDelegation).toHaveBeenCalledTimes(1);
    // Another person in the same room, and an outage, are not remembered.
    const other: ProvenRequester = {
      ...matrixProof,
      body: { requesterMatrixUserId: "@other:example.test" },
    };
    expect(offersMailItemsTool(adminTurn(), () => other)).toBe(true);
    resetAdminDeskRoomRefusals();
    lookupDelegation.mockRejectedValueOnce(new Error("Fi user delegation failed (503)"));
    await expect(exchangeDesk(api, adminTurn(), ROOM, () => matrixProof)).rejects.toThrow("(503)");
    expect(offersMailItemsTool(adminTurn(), () => matrixProof)).toBe(true);
  });
});
