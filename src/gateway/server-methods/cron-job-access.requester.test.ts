import { describe, expect, it } from "vitest";
import { createAccountCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import type { CronJob } from "../../cron/types.js";
import type { CronCallerScope } from "./cron-caller-scope.js";
import { cronJobRequesterRefusal } from "./cron-job-access.js";

const creator = {
  version: 1 as const,
  channel: "slack",
  accountId: "default",
  senderId: "U0CREATOR1",
};

function job(withCreator = true): CronJob {
  return {
    id: "job-1",
    name: "report",
    enabled: true,
    owner: {
      agentId: "cellect-fi-admin",
      sessionKey: "agent:cellect-fi-admin:slack:channel:c1",
      accountId: "default",
    },
    scheduledToolPolicy: createAccountCronScheduledToolPolicy({
      ownerSessionKey: "agent:cellect-fi-admin:slack:channel:c1",
      ownerAccountId: "default",
    }),
    payload: { kind: "agentTurn", message: "go", toolsAllow: ["exec"] },
    toolsAllowProvenance: withCreator
      ? { version: 1, source: "authenticated-requester", channelRequester: creator }
      : undefined,
  } as unknown as CronJob;
}

const scope = (overrides: Partial<CronCallerScope> = {}): CronCallerScope => ({
  kind: "agentTool",
  agentId: "cellect-fi-admin",
  sessionKey: "agent:cellect-fi-admin:slack:channel:c1",
  accountId: "default",
  ...overrides,
});
const asSender = (senderId: string) =>
  scope({
    toolsAllowProvenance: {
      version: 1,
      source: "authenticated-requester",
      channelRequester: { ...creator, senderId },
    },
  });

describe("running or editing a job that acts as its creator", () => {
  it("admits the creator themselves", () => {
    expect(cronJobRequesterRefusal(job(), asSender("U0CREATOR1"))).toBeUndefined();
  });

  it("refuses another member of the same room", () => {
    expect(cronJobRequesterRefusal(job(), asSender("U0OTHER0001"))).toMatch(/created it/);
  });

  it("refuses a turn with no verified sender", () => {
    expect(cronJobRequesterRefusal(job(), scope())).toMatch(/created it/);
  });

  it("refuses the same sender id arriving on another channel or account", () => {
    for (const other of [{ channel: "matrix" }, { accountId: "other" }]) {
      const caller = scope({
        toolsAllowProvenance: {
          version: 1,
          source: "authenticated-requester",
          channelRequester: { ...creator, ...other },
        },
      });
      expect(cronJobRequesterRefusal(job(), caller)).toMatch(/created it/);
    }
  });

  it("does not ask callers holding the existing management authority, or operators", () => {
    expect(cronJobRequesterRefusal(job(), scope({ manageAll: () => {} }))).toBeUndefined();
    expect(cronJobRequesterRefusal(job(), undefined)).toBeUndefined();
  });

  it("leaves a job with no stored creator unchanged", () => {
    expect(cronJobRequesterRefusal(job(false), scope())).toBeUndefined();
  });
});
