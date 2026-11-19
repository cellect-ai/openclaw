import { afterEach, describe, expect, it } from "vitest";
import {
  createCronRegressionState as createCronServiceState,
  createDefaultIsolatedRunner,
  createIsolatedRegressionJob,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import {
  consumeScheduledRequesterLoss,
  registerScheduledRequester,
  reportScheduledRequesterLost,
} from "../../infra/scheduled-requester.js";
import type { DeferredCronNotifications } from "./state.js";
import { applyJobResult } from "./timer-outcomes.js";

setupCronRegressionFixtures({ prefix: "cron-service-requester-lost-" });

const startedAt = Date.parse("2026-11-18T10:00:00.000Z");
function fixture() {
  const job = createIsolatedRegressionJob({
    id: "job-1",
    name: "weekly report",
    scheduledAt: startedAt,
    schedule: { kind: "every", everyMs: 60_000, anchorMs: startedAt },
    payload: { kind: "agentTurn", message: "report" },
  });
  const state = createCronServiceState({
    storePath: "/tmp/cron-requester-lost.json",
    nowMs: () => startedAt,
    runIsolatedAgentJob: createDefaultIsolatedRunner(),
  });
  return { job, state };
}
const ok = { status: "ok" as const, startedAt, endedAt: startedAt + 1_000 };

afterEach(() => {
  consumeScheduledRequesterLoss("job-1");
});

function loseRequester() {
  const release = registerScheduledRequester({
    runId: "run-1",
    sessionKey: "agent:a:cron:job-1",
    jobId: "job-1",
    requester: { channel: "slack", accountId: "default", senderId: "U0CREATOR1" },
  });
  reportScheduledRequesterLost("run-1", "agent:a:cron:job-1");
  release();
}

describe("a scheduled run whose creator lost Fi access", () => {
  it("disables the job and queues the existing disable notice, even when the run itself ended ok", () => {
    const { job, state } = fixture();
    const deferredNotifications: DeferredCronNotifications = [];
    loseRequester();
    applyJobResult(state, job, ok, { deferredNotifications });
    expect(job.enabled).toBe(false);
    expect(job.state.nextRunAtMs).toBeUndefined();
    expect(job.state.autoDisabled).toMatchObject({ reason: "consecutive-failures" });
    expect(deferredNotifications).toHaveLength(1);
    expect(deferredNotifications[0]).toMatchObject({
      kind: "auto-disabled",
      text: expect.stringContaining("no longer has access"),
    });
  });

  it("disables on the first failed run instead of waiting out the failure streak", () => {
    const { job, state } = fixture();
    const deferredNotifications: DeferredCronNotifications = [];
    loseRequester();
    applyJobResult(
      state,
      job,
      { ...ok, status: "error", error: "requester gone" },
      { deferredNotifications },
    );
    expect(job.enabled).toBe(false);
    expect(deferredNotifications.filter((entry) => entry.kind === "auto-disabled")).toHaveLength(1);
  });

  it("leaves other runs of the job alone", () => {
    const { job, state } = fixture();
    const deferredNotifications: DeferredCronNotifications = [];
    applyJobResult(state, job, ok, { deferredNotifications });
    expect(job.enabled).toBe(true);
    expect(job.state.nextRunAtMs).toBeDefined();
    expect(deferredNotifications).toHaveLength(0);
  });

  it("does not replay a loss when startup recovery re-applies a settled run", () => {
    const { job, state } = fixture();
    loseRequester();
    applyJobResult(state, job, ok, { deferredNotifications: [], replay: true });
    expect(job.enabled).toBe(true);
  });
});
