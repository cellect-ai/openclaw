import { afterEach, describe, expect, it } from "vitest";
import { createAccountCronScheduledToolPolicy } from "../../cron/scheduled-tool-policy.js";
import type { CronJob } from "../../cron/types.js";
import {
  createCronCreatorAuthorityRunScope,
  mintCronCreatorAuthorityGrant,
  revokeCronCreatorAuthorityRunScope,
} from "../cron-creator-authority-grant.js";
import {
  cronPatchSessionRefsMatchCaller,
  readCronCallerScope,
  type CronCallerScope,
} from "./cron-caller-scope.js";
import { cronJobRequesterRefusal } from "./cron-job-access.js";
import type { GatewayClient } from "./types.js";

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

describe("through the caller scope a gateway handler reads", () => {
  const SESSION = "agent:cellect-fi-admin:slack:channel:c1";
  const scopes: Array<ReturnType<typeof createCronCreatorAuthorityRunScope>> = [];
  afterEach(() => {
    scopes.splice(0).forEach((scope) => revokeCronCreatorAuthorityRunScope(scope));
  });

  /** A live channel turn whose verified sender holds a requester grant, as the cron tool mints it. */
  function callerScopeFor(senderId: string) {
    const runId = `run-${senderId}`;
    const scope = createCronCreatorAuthorityRunScope(
      runId,
      { kind: "external", channel: "slack" },
      undefined,
      undefined,
      { ...creator, senderId },
    );
    scopes.push(scope);
    const grant = mintCronCreatorAuthorityGrant(
      scope,
      undefined,
      undefined,
      undefined,
      "requester",
    );
    const client = {
      internal: {
        agentRuntimeIdentity: {
          agentId: "cellect-fi-admin",
          sessionKey: SESSION,
          turnSourceChannel: "slack",
          turnSourceAccountId: "default",
          operationalRunInstance: { runId },
          cronCreatorAuthorityGrant: grant,
        },
      },
    } as unknown as GatewayClient;
    return readCronCallerScope(client);
  }

  it("admits the creator and refuses another verified member of the room", () => {
    expect(cronJobRequesterRefusal(job(), callerScopeFor("U0CREATOR1"))).toBeUndefined();
    expect(cronJobRequesterRefusal(job(), callerScopeFor("U0OTHER0001"))).toMatch(/created it/);
  });

  it("refuses a turn whose identity carries no requester grant at all", () => {
    const client = {
      internal: {
        agentRuntimeIdentity: {
          agentId: "cellect-fi-admin",
          sessionKey: SESSION,
          turnSourceChannel: "slack",
          turnSourceAccountId: "default",
          operationalRunInstance: { runId: "run-none" },
        },
      },
    } as unknown as GatewayClient;
    expect(cronJobRequesterRefusal(job(), readCronCallerScope(client))).toMatch(/created it/);
  });
});

describe("a job's own run", () => {
  it("may run itself", () => {
    expect(cronJobRequesterRefusal(job(), scope({ currentJobId: "job-1" }))).toBeUndefined();
    expect(cronJobRequesterRefusal(job(), scope({ currentJobId: "job-2" }))).toMatch(/created it/);
  });
});

describe("the hook: session namespace", () => {
  const hook = "agent:cellect-fi-admin:hook:fi-mail:abc";

  it("cannot be the target of a job a non-managing caller creates or edits", () => {
    expect(cronPatchSessionRefsMatchCaller({ sessionTarget: `session:${hook}` }, scope())).toBe(
      false,
    );
    expect(cronPatchSessionRefsMatchCaller({ sessionKey: hook }, scope())).toBe(false);
    expect(
      cronPatchSessionRefsMatchCaller(
        { sessionTarget: "session:agent:cellect-fi-admin:slack:channel:c1" },
        scope(),
      ),
    ).toBe(true);
  });

  it("stays open to management authority, and does not hide jobs already stored", () => {
    expect(
      cronPatchSessionRefsMatchCaller(
        { sessionTarget: `session:${hook}` },
        scope({ manageAll: () => {} }),
      ),
    ).toBe(true);
    expect(
      cronPatchSessionRefsMatchCaller({ sessionKey: hook }, scope(), { existingJob: true }),
    ).toBe(true);
  });
});
