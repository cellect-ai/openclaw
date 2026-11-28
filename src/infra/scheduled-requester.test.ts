import { afterEach, describe, expect, it } from "vitest";
import {
  consumeScheduledRequesterLoss,
  lookupScheduledRequester,
  registerScheduledRequester,
  reportScheduledRequesterLost,
} from "./scheduled-requester.js";

const requester = { channel: "slack", accountId: "default", senderId: "U0CREATOR1" };
const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  consumeScheduledRequesterLoss("job-1");
});
const bind = (runId = "run-1", sessionKey = "agent:a:cron:job-1") => {
  releases.push(registerScheduledRequester({ runId, sessionKey, jobId: "job-1", requester }));
};

describe("scheduled requester custody", () => {
  it("hands the creator only to the exact run and session that were bound", () => {
    bind();
    expect(lookupScheduledRequester("run-1", "AGENT:a:cron:job-1")).toEqual({
      scheduledRequester: requester,
      scheduledJobId: "job-1",
    });
    expect(lookupScheduledRequester("run-2", "agent:a:cron:job-1")).toEqual({});
    expect(lookupScheduledRequester("run-1", "agent:a:main")).toEqual({});
    expect(lookupScheduledRequester(undefined, "agent:a:cron:job-1")).toEqual({});
  });

  it("returns a copy, so a consumer cannot rewrite the bound creator", () => {
    bind();
    const bound = lookupScheduledRequester("run-1", "agent:a:cron:job-1").scheduledRequester!;
    bound.senderId = "U0OTHER0001";
    expect(lookupScheduledRequester("run-1", "agent:a:cron:job-1").scheduledRequester).toEqual(
      requester,
    );
  });

  it("binds the job alone when it stored no creator, so the run is still known as scheduled", () => {
    releases.push(
      registerScheduledRequester({
        runId: "run-1",
        sessionKey: "agent:a:cron:job-1",
        jobId: "job-1",
        requester: undefined,
      }),
    );
    expect(lookupScheduledRequester("run-1", "agent:a:cron:job-1")).toEqual({
      scheduledJobId: "job-1",
    });
  });

  it("refuses a new run rather than letting it look interactive when custody is full", () => {
    for (let index = 0; index < 512; index += 1) {
      releases.push(
        registerScheduledRequester({
          runId: `fill-${index}`,
          sessionKey: "agent:a:cron:job-1",
          jobId: "job-1",
          requester,
        }),
      );
    }
    expect(() =>
      registerScheduledRequester({
        runId: "overflow",
        sessionKey: "agent:a:cron:job-1",
        jobId: "job-1",
        requester,
      }),
    ).toThrow(/capacity/);
  });

  it("forgets the run when it settles", () => {
    bind();
    releases.splice(0).forEach((release) => release());
    expect(lookupScheduledRequester("run-1", "agent:a:cron:job-1")).toEqual({});
  });

  it("records a loss only for a bound run, and hands it over once", () => {
    expect(reportScheduledRequesterLost("run-1", "agent:a:cron:job-1")).toBe(false);
    expect(consumeScheduledRequesterLoss("job-1")).toBe(false);
    bind();
    expect(reportScheduledRequesterLost("run-1", "agent:a:other")).toBe(false);
    expect(reportScheduledRequesterLost("run-1", "agent:a:cron:job-1")).toBe(true);
    expect(consumeScheduledRequesterLoss("job-1")).toBe(true);
    expect(consumeScheduledRequesterLoss("job-1")).toBe(false);
  });
});
