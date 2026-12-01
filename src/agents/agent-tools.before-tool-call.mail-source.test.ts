import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMailWakeSourceLock } from "../infra/mail-wake-source-lock.js";
import { resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { readToolExecutionRefusal } from "./tool-effect-receipt.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

describe("mail source requester continuation admission", () => {
  afterEach(() => resetGlobalHookRunner());

  it.each(["sessions_spawn", "sessions_send", "subagents", "cron", "automations"])(
    "blocks %s before any requester continuation or child credential can be minted",
    async (name) => {
      const release = registerMailWakeSourceLock({
        runId: "mail-run",
        sessionKey: "agent:cellect-fi-admin:hook:fi-mail:thread",
        capability: `slw:carrier:${"a".repeat(43)}`,
      });
      const mintChildCredential = vi.fn();
      const createRequesterContinuation = vi.fn(async () => {
        mintChildCredential();
        return { content: [{ type: "text" as const, text: "child started" }], details: {} };
      });
      const tool = wrapToolWithBeforeToolCallHook(
        {
          name,
          label: name,
          description: name,
          parameters: { type: "object", properties: {} },
          execute: createRequesterContinuation,
        },
        {
          agentId: "cellect-fi-admin",
          sessionKey: "agent:cellect-fi-admin:hook:fi-mail:thread",
          runId: "mail-run",
        },
      );
      try {
        const result = await tool.execute("child", {
          requesterProfile: { channel: "slack", senderId: "U12345678" },
          sessionKey: "agent:cellect-fi-admin:slack:direct:u12345678",
          sourceLockCapability: "",
          hookMailWakeSessionKey: "",
        });
        expect(readToolExecutionRefusal(result)).toBeDefined();
        expect(createRequesterContinuation).not.toHaveBeenCalled();
        expect(mintChildCredential).not.toHaveBeenCalled();
      } finally {
        release();
      }
    },
  );

  it.each(["automations", "cron"])(
    "lets %s record this mail run's own result, and nothing else",
    async (name) => {
      const sessionKey = "agent:cellect-fi-admin:hook:fi-mail:thread";
      const release = registerMailWakeSourceLock({
        runId: "mail-run",
        sessionKey,
        capability: `slw:carrier:${"a".repeat(43)}`,
      });
      const execute = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "recorded" }],
        details: {},
      }));
      const tool = wrapToolWithBeforeToolCallHook(
        {
          name,
          label: name,
          description: name,
          parameters: { type: "object", properties: {} },
          execute,
        },
        { agentId: "cellect-fi-admin", sessionKey, runId: "mail-run" },
      );
      try {
        const recorded = await tool.execute("record", {
          action: "record_result",
          outcome: "no_change",
        });
        expect(readToolExecutionRefusal(recorded)).toBeUndefined();
        expect(execute).toHaveBeenCalledTimes(1);
        const scheduled = await tool.execute("add", { action: "add" });
        expect(readToolExecutionRefusal(scheduled)).toBeDefined();
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    },
  );

  it("lets a mail wake with no person behind it open a read-only helper", async () => {
    const sessionKey = "agent:cellect-fi-admin:hook:fi-mail:thread";
    const release = registerMailWakeSourceLock({
      runId: "mail-run",
      sessionKey,
      capability: `slw:carrier:${"a".repeat(43)}`,
    });
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "helper started" }],
      details: {},
    }));
    const spawn = wrapToolWithBeforeToolCallHook(
      {
        name: "sessions_spawn",
        label: "spawn",
        description: "spawn",
        parameters: { type: "object", properties: {} },
        execute,
      },
      { agentId: "cellect-fi-admin", sessionKey, runId: "mail-run" },
    );
    const caller = (requesterOrigin: Record<string, unknown>) =>
      ({ agentId: "cellect-fi-admin", sessionKey, requesterOrigin }) as Parameters<
        typeof withGatewayToolCallerIdentity
      >[0];
    try {
      const wake = await withGatewayToolCallerIdentity(caller({ sessionKey }), () =>
        spawn.execute("wake", { task: "read the hook history" }),
      );
      expect(readToolExecutionRefusal(wake)).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      // A person's requester keeps the existing refusal in a mail wake.
      const person = await withGatewayToolCallerIdentity(
        caller({ sessionKey, messageProvider: "slack", senderId: "U12345678" }),
        () => spawn.execute("person", { task: "act" }),
      );
      expect(readToolExecutionRefusal(person)).toBeDefined();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it("also blocks isolated mail runs without receipts, and leaves unrelated manual sessions available", async () => {
    const sessionKey = "agent:cellect-fi-admin:cron:projection:run:isolated";
    const release = registerMailWakeSourceLock({
      runId: "isolated-mail",
      sessionKey,
      capability: undefined,
      mailSessionKey: "agent:cellect-fi-admin:hook:fi-mail:thread",
    });
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "started" }],
      details: {},
    }));
    const source = {
      name: "sessions_spawn",
      label: "spawn",
      description: "spawn",
      parameters: { type: "object", properties: {} },
      execute,
    };
    try {
      expect(
        readToolExecutionRefusal(
          await wrapToolWithBeforeToolCallHook(source, {
            sessionKey,
            runId: "isolated-mail",
          }).execute("mail", {}),
        ),
      ).toBeDefined();
      expect(execute).not.toHaveBeenCalled();
      const manual = wrapToolWithBeforeToolCallHook(source, {
        sessionKey: "agent:cellect-fi-admin:slack:direct:u12345678",
        runId: "manual",
      });
      expect(readToolExecutionRefusal(await manual.execute("manual", {}))).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });
});
