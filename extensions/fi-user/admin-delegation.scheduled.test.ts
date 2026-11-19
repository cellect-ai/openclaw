import { afterEach, describe, expect, it } from "vitest";
import {
  registerScheduledRequester,
  consumeScheduledRequesterLoss,
} from "../../src/infra/scheduled-requester.js";
import {
  installDelegationFixtures,
  fetchMock,
  mints,
  mintBody,
  plugin,
  TOKEN,
} from "./admin-delegation.test-helpers.js";

installDelegationFixtures();

const SESSION = "agent:cellect-fi-admin:cron:job-1";
const SLACK = { channel: "slack", accountId: "adminprod", senderId: "u0creator1" };
const scheduledContext = { scheduledRequester: SLACK, scheduledJobId: "job-1" };
const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  consumeScheduledRequesterLoss("job-1");
});

/** The host binds the creator to the run exactly as the cron executor does. */
function bind(runId = "run-1", requester: typeof SLACK | undefined = SLACK) {
  releases.push(
    registerScheduledRequester({ runId, sessionKey: SESSION, jobId: "job-1", requester }),
  );
}
const cronStart = (extra: Record<string, unknown> = {}) => ({
  sessionKey: SESSION,
  channel: "last",
  trigger: "cron",
  senderId: undefined,
  ...extra,
});
const cronExec = (extra: Record<string, unknown> = {}) => ({
  sessionKey: SESSION,
  requester: undefined,
  ...extra,
});

describe("a scheduled admin run acts as the creator of its job", () => {
  it("mints the creator's own token and says which job asked", async () => {
    const turn = plugin();
    bind();
    await turn.start(cronStart(scheduledContext));
    const result = await turn.exec(cronExec(scheduledContext));
    expect(result?.params.env).toMatchObject({ FI_DELEGATED_USER_TOKEN: TOKEN });
    expect(mintBody()).toEqual({
      requesterSenderId: "U0CREATOR1",
      agentId: "cellect-fi-admin",
      scheduledJobId: "job-1",
    });
  });

  it("blocks a command when the job stored no creator, instead of using the sandbox login", async () => {
    const turn = plugin();
    await turn.start(cronStart());
    const result = await turn.exec(cronExec());
    expect(result).toMatchObject({
      block: true,
      blockReason: expect.stringContaining("no verified creator"),
    });
    expect(mints()).toHaveLength(0);
  });

  it("does not take the creator from a live-looking sender or the model's input", async () => {
    const turn = plugin();
    await turn.start(cronStart({ senderId: "U0OTHER001" }));
    const result = await turn.exec(
      cronExec({ requester: { channel: "slack", senderId: "U0OTHER001" } }),
      { params: { command: "cellect commands list", env: { FI_DELEGATED_USER_TOKEN: "forged" } } },
    );
    expect(result).toMatchObject({ block: true });
    expect(mints()).toHaveLength(0);
  });

  it("blocks and flags the job when Fi no longer knows the creator (404)", async () => {
    const turn = plugin();
    bind();
    fetchMock.mockImplementation(async () => new Response("Not found", { status: 404 }));
    await turn.start(cronStart(scheduledContext));
    const result = await turn.exec(cronExec(scheduledContext));
    expect(result).toMatchObject({ block: true });
    expect(consumeScheduledRequesterLoss("job-1")).toBe(true);
  });

  it("blocks and flags the job when Fi refuses the creator (403)", async () => {
    const turn = plugin();
    bind();
    fetchMock.mockImplementation(async () => new Response("Forbidden", { status: 403 }));
    await turn.start(cronStart(scheduledContext));
    const result = await turn.exec(cronExec(scheduledContext));
    expect(result).toMatchObject({ block: true });
    expect(consumeScheduledRequesterLoss("job-1")).toBe(true);
  });

  it("blocks without flagging the job when Fi is merely unavailable", async () => {
    const turn = plugin();
    bind();
    fetchMock.mockImplementation(async () => new Response("down", { status: 503 }));
    await turn.start(cronStart(scheduledContext));
    const result = await turn.exec(cronExec(scheduledContext));
    expect(result).toMatchObject({ block: true });
    expect(consumeScheduledRequesterLoss("job-1")).toBe(false);
  });

  it("leaves a heartbeat run on its own path", async () => {
    const turn = plugin();
    await turn.start(cronStart({ trigger: "heartbeat" }));
    const result = await turn.exec(cronExec());
    expect(result?.block).toBeUndefined();
    expect(mints()).toHaveLength(0);
  });

  it("leaves a hook wake other than the scheduler's own on its own path", async () => {
    const hookSession = "agent:cellect-fi-admin:hook:fi-shadow:abc";
    const turn = plugin();
    await turn.start(cronStart({ sessionKey: hookSession }));
    const result = await turn.exec(cronExec({ sessionKey: hookSession }));
    expect(result?.block).toBeUndefined();
    expect(mints()).toHaveLength(0);
  });

  it("does not block a scheduled run's commands for another agent", async () => {
    const turn = plugin();
    await turn.start(cronStart({ agentId: "other-agent" }));
    const result = await turn.exec(cronExec({ agentId: "other-agent" }));
    expect(result?.block).toBeUndefined();
    expect(mints()).toHaveLength(0);
  });
});
