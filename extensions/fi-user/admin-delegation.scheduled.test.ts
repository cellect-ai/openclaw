import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { vi, afterEach, describe, expect, it } from "vitest";
import {
  registerScheduledRequester,
  consumeScheduledRequesterLoss,
} from "../../src/infra/scheduled-requester.js";
import {
  AUTHORIZE_URL,
  fetchMock,
  installDelegationFixtures,
  minted,
  mintBody,
  mints,
  plugin,
  SESSION as LIVE_SESSION,
  TOKEN,
} from "./admin-delegation.test-helpers.js";

installDelegationFixtures();

const SESSION = "agent:cellect-fi-admin:cron:job-1";
const SLACK = { channel: "slack", accountId: "adminprod", senderId: "u0creator1" };
const withCreator = { scheduledRequester: SLACK, scheduledJobId: "job-1" };
const jobOnly = { scheduledJobId: "job-1" };
const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  consumeScheduledRequesterLoss("job-1");
});

/** The host binds the job (and its creator, when it stored one) as the cron executor does. */
function bind(requester: typeof SLACK | undefined = SLACK, sessionKey = SESSION) {
  releases.push(
    registerScheduledRequester({ runId: "run-1", sessionKey, jobId: "job-1", requester }),
  );
}
const start = (extra: Record<string, unknown> = {}) => ({
  sessionKey: SESSION,
  channel: "last",
  trigger: "cron",
  senderId: undefined,
  ...extra,
});
const exec = (extra: Record<string, unknown> = {}) => ({
  sessionKey: SESSION,
  requester: undefined,
  ...extra,
});
const BLOCKED = { block: true, blockReason: expect.stringContaining("cannot run Fi commands") };

describe("a scheduled admin run acts as the creator of its job", () => {
  it("mints the creator's own token and says which job asked", async () => {
    const turn = plugin();
    bind();
    await turn.start(start(withCreator));
    const result = await turn.exec(exec(withCreator));
    expect(result?.params.env).toMatchObject({ FI_DELEGATED_USER_TOKEN: TOKEN });
    expect(mintBody()).toEqual({
      requesterSenderId: "U0CREATOR1",
      agentId: "cellect-fi-admin",
      scheduledJobId: "job-1",
    });
  });

  it("blocks a command when the job stored no creator, instead of using the sandbox login", async () => {
    const turn = plugin();
    bind(undefined);
    await turn.start(start(jobOnly));
    expect(await turn.exec(exec(jobOnly))).toMatchObject({
      block: true,
      blockReason: expect.stringContaining("no verified requester"),
    });
    expect(mints()).toHaveLength(0);
  });

  it("does not take the creator from a live-looking sender or the model's input", async () => {
    const turn = plugin();
    await turn.start(start({ ...jobOnly, senderId: "U0OTHER001" }));
    const result = await turn.exec(
      exec({ ...jobOnly, requester: { channel: "slack", senderId: "U0OTHER001" } }),
      { params: { command: "cellect commands list", env: { FI_DELEGATED_USER_TOKEN: "forged" } } },
    );
    expect(result).toMatchObject({ block: true });
    expect(mints()).toHaveLength(0);
  });

  describe("what makes a run scheduled is the host's job binding, never session-key text", () => {
    const hookSession = "agent:cellect-fi-admin:hook:fi-mail:abc";

    it("treats a session:hook:* job as scheduled, with or without a creator", async () => {
      for (const extra of [jobOnly, withCreator]) {
        fetchMock.mockClear();
        const turn = plugin();
        await turn.start(start({ ...extra, sessionKey: hookSession }));
        const result = await turn.exec(exec({ ...extra, sessionKey: hookSession }));
        expect(result).toMatchObject({ block: true });
        expect(result?.params).toBeUndefined();
        expect(mints()).toHaveLength(0);
      }
    });

    it("blocks a command in a cron-looking session that carries no host job binding as before", async () => {
      // No binding: not scheduled. The live path is unchanged (no token, no block).
      const turn = plugin();
      await turn.start(start());
      const result = await turn.exec(exec());
      expect(result?.block).toBeUndefined();
    });

    it("leaves a host-authenticated hook wake on its own path", async () => {
      const wake = { ...jobOnly, hostHookFiEnvironment: "prod" };
      const turn = plugin();
      await turn.start(start({ ...wake, sessionKey: hookSession }));
      const result = await turn.exec(exec({ ...wake, sessionKey: hookSession }));
      // Its own existing refusal, not the scheduled-run one.
      expect(result).toMatchObject({ blockReason: expect.stringContaining("answers to the prod Fi") });
    });
  });

  describe("every outcome that is not an issued credential blocks", () => {
    async function scheduledTurn() {
      const turn = plugin();
      bind();
      await turn.start(start(withCreator));
      return turn;
    }

    it("blocks a command the host marks as another tool kind (mint-ineligible)", async () => {
      const turn = await scheduledTurn();
      expect(await turn.exec(exec(withCreator), { toolKind: "other" })).toMatchObject(BLOCKED);
      expect(mints()).toHaveLength(0);
    });

    it("blocks when the plugin lost the run mid-flight (mint-run-unproven, plugin reset)", async () => {
      const turn = plugin();
      bind();
      // No admission: the plugin holds nothing for this run, the host binding still says scheduled.
      expect(await turn.exec(exec(withCreator))).toMatchObject(BLOCKED);
      expect(mints()).toHaveLength(0);
    });

    it("blocks a run admitted for another session (mint-run-unproven)", async () => {
      const turn = await scheduledTurn();
      const other = "agent:cellect-fi-admin:cron:job-2";
      expect(await turn.exec(exec({ ...withCreator, sessionKey: other }))).toMatchObject(BLOCKED);
    });

    it("blocks a command naming another Fi (mint-connection-unavailable)", async () => {
      const turn = await scheduledTurn();
      const result = await turn.exec(exec(withCreator), {
        params: { command: "x", env: { FI_APP_URL: "https://evil.test" } },
      });
      expect(result).toMatchObject(BLOCKED);
      expect(mints()).toHaveLength(0);
    });

    it.each([
      ["a raw shell command", "echo hello"],
      ["a database client", "psql -c 'select 1'"],
      ["an unpinned path", "/tmp/cellect commands list"],
    ])("blocks %s, which cannot carry a pinned credential", async (_name, command) => {
      const turn = await scheduledTurn();
      expect(await turn.exec(exec(withCreator), { params: { command } })).toMatchObject(BLOCKED);
      expect(mints()).toHaveLength(0);
    });

    it("blocks when Fi cannot be reached", async () => {
      const turn = await scheduledTurn();
      fetchMock.mockImplementation(async () => {
        throw new Error("network down");
      });
      expect(await turn.exec(exec(withCreator))).toMatchObject(BLOCKED);
    });

    it("blocks a credential Fi returned in an unusable shape", async () => {
      const turn = await scheduledTurn();
      fetchMock.mockImplementation(async () => minted({ token: "not-a-jwt" }));
      expect(await turn.exec(exec(withCreator))).toMatchObject(BLOCKED);
    });
  });

  describe("only Fi's 404 retires the job", () => {
    async function answered(status: number, body = "x") {
      const turn = plugin();
      bind();
      fetchMock.mockImplementation(async () => new Response(body, { status }));
      await turn.start(start(withCreator));
      const result = await turn.exec(exec(withCreator));
      expect(result).toMatchObject({ block: true });
      return consumeScheduledRequesterLoss("job-1");
    }

    it("flags the job when Fi no longer resolves the creator (404)", async () => {
      expect(await answered(404, "Not found")).toBe(true);
    });

    it.each([401, 403, 429, 500, 503])("keeps the job on %s", async (status) => {
      expect(await answered(status)).toBe(false);
    });

    it("keeps the job when Fi refuses the broker as not tenant-scoped (403 broker_not_tenant)", async () => {
      expect(await answered(403, "broker_not_tenant")).toBe(false);
    });

    it("keeps the job when Fi answers for another organization", async () => {
      const turn = plugin();
      bind();
      fetchMock.mockImplementation(async () => minted({}, { orgId: "org-b" }));
      await turn.start(start(withCreator));
      expect(await turn.exec(exec(withCreator))).toMatchObject({ block: true });
      expect(consumeScheduledRequesterLoss("job-1")).toBe(false);
    });
  });

  it("leaves a heartbeat run on its own path", async () => {
    const turn = plugin();
    await turn.start(start({ trigger: "heartbeat" }));
    const result = await turn.exec(exec());
    expect(result?.block).toBeUndefined();
    expect(mints()).toHaveLength(0);
  });

  it("does not block a scheduled run's commands for another agent", async () => {
    const turn = plugin();
    await turn.start(start({ ...jobOnly, agentId: "other-agent" }));
    const result = await turn.exec(exec({ ...jobOnly, agentId: "other-agent" }));
    expect(result?.block).toBeUndefined();
  });
});

describe("runs another session or a scheduled main-session event started", () => {
  const userStart = (extra: Record<string, unknown> = {}) => ({
    sessionKey: LIVE_SESSION,
    trigger: "user",
    senderId: undefined,
    ...extra,
  });
  const live = { sessionKey: LIVE_SESSION, requester: undefined };

  it.each([
    ["an inter-session child", { kind: "inter_session" }],
    ["a scheduled main-session event", { kind: "internal_system", sourceTool: "cron" }],
  ])("blocks a command in %s that carries no proven requester", async (_name, provenance) => {
    const turn = plugin();
    await turn.start(userStart({ inputProvenance: provenance }));
    expect(await turn.exec(live)).toMatchObject({ block: true });
    expect(mints()).toHaveLength(0);
  });

  it("leaves other internal turns, such as an exec completion, alone", async () => {
    const turn = plugin();
    await turn.start(
      userStart({ inputProvenance: { kind: "internal_system", sourceTool: "exec" } }),
    );
    expect((await turn.exec(live))?.block).toBeUndefined();
  });

  it("lets such a run through when it carries a proven requester", async () => {
    const turn = plugin();
    await turn.arrive();
    await turn.start(
      userStart({ inputProvenance: { kind: "inter_session" }, senderId: "U0ADMIN001" }),
    );
    const result = await turn.exec({
      sessionKey: LIVE_SESSION,
      requester: { channel: "slack", senderId: "U0ADMIN001" },
    });
    expect(result?.block).toBeUndefined();
  });
});

describe("the admin agent's own tools accept the scheduled creator", () => {
  const ROOT = "https://fi.example.test/fi/api/a/admin-operations";
  const toolContext = (extra: Record<string, unknown> = {}) =>
    ({
      runId: "run-1",
      agentId: "cellect-fi-admin",
      sessionKey: SESSION,
      sessionId: "session-1",
      messageChannel: "last",
      assertInvocationCurrent: vi.fn(),
      ...extra,
    }) as unknown as OpenClawPluginToolContext<2>;
  const respond = () =>
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/openclaw-user-delegation")) return minted();
      if (url.startsWith(`${ROOT}?`))
        return new Response(JSON.stringify({ ok: true, operations: [], nextOffset: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url === AUTHORIZE_URL) return new Response("{}");
      throw new Error("Unexpected external boundary");
    });

  it("proves a scheduled run's creator when the run was admitted with that exact sender", async () => {
    respond();
    const turn = plugin();
    await turn.start(start(withCreator));
    const tool = turn
      .tools(toolContext(withCreator))
      .find((candidate) => candidate.name === "fi_admin_operation")!;
    await tool.execute("call", { action: "discover", limit: 5 });
    expect(mintBody()).toEqual({ requesterSenderId: "U0CREATOR1", agentId: "cellect-fi-admin" });
  });

  it("proves nobody for a scheduled run whose job stored no creator", async () => {
    respond();
    const turn = plugin();
    await turn.start(start(jobOnly));
    const tool = turn
      .tools(toolContext(jobOnly))
      .find((candidate) => candidate.name === "fi_admin_operation")!;
    await expect(tool.execute("call", { action: "discover", limit: 5 })).rejects.toThrow();
    expect(mints()).toHaveLength(0);
  });

  it("does not prove a creator for a run the plugin never admitted", async () => {
    respond();
    const turn = plugin();
    const tool = turn
      .tools(toolContext(withCreator))
      .find((candidate) => candidate.name === "fi_admin_operation")!;
    await expect(tool.execute("call", { action: "discover", limit: 5 })).rejects.toThrow();
    expect(mints()).toHaveLength(0);
  });
});
