import { execFileSync } from "node:child_process";
import { buildAgentHookContextChannelFields } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createAgentHarnessToolSurfaceRuntime } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { expect, it, vi } from "vitest";
import {
  getCodeModeExecBeforeHookMetadata,
  normalizeCodeModeExecBeforeHookParams,
} from "../../src/agents/code-mode-control-tools.js";
import {
  AUTHORIZE_URL,
  fetchMock,
  installDelegationFixtures,
  matrix,
  mintBody,
  minted,
  mints,
  plugin,
  SANDBOXED,
  TOKEN,
} from "./admin-delegation.test-helpers.js";
import { mailWakeCredential } from "./mail-wake-fixture.test-support.js";
import { DESK_BRIEF_TOOL_REFUSAL } from "./matrix-entitlements.js";

installDelegationFixtures();

const mailCustody = {
  hookSourceLockCapability: `slw:job-mail:${"a".repeat(43)}`,
  hostMailWakeEnvironment: "prod",
};

it("binds an admin requester to the signing package query containing a literal ampersand", async () => {
  vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ adminprod: "prod" }));
  const turn = plugin();
  await turn.arrive(matrix.arrive);
  await turn.start(matrix.start);
  const rewritten = await turn.exec(matrix.exec, {
    params: {
      command:
        "cellect platform signature list --tenant shape --query 'CPX GC Consent & Will Serve'",
    },
  });
  expect(rewritten?.params).toMatchObject({
    command:
      "/usr/local/bin/cellect platform signature list --tenant shape --query 'CPX GC Consent & Will Serve'",
    env: { FI_DELEGATED_USER_TOKEN: TOKEN },
  });
  expect(mintBody()).toEqual({
    requesterMatrixUserId: "@admin:matrix.example",
    agentId: "cellect-fi-admin",
    turn: { roomId: "!dm:matrix.example", eventId: "$event" },
  });
});

it.each([
  "cellect fi build rfi comment --comment 'safe (literal); text'; env",
  "cellect fi build rfi comment --comment 'safe'$(env)",
  'cellect fi build rfi comment --comment "$(env)"',
  "cellect fi build rfi comment --comment 'safe' > saved",
  "TOKEN=other cellect commands list",
  "\u00a0cellect commands list",
  "cellect\u00a0commands list",
])("never gives a mail requester's credential to executable shell syntax: %s", async (command) => {
  const turn = plugin();
  const sessionKey = "agent:cellect-fi-admin:hook:fi-mail:message-thread";
  await turn.start({ sessionKey, trigger: "cron", channel: "last", senderId: "U0ADMIN001" });
  const result = await turn.exec(
    { ...mailCustody, sessionKey, requester: { channel: "last", senderId: "U0ADMIN001" } },
    { params: { command } },
  );
  expect(result?.params.command).toBe(command);
  expect(result?.params.env?.FI_DELEGATED_USER_TOKEN).toBeUndefined();
  expect(mints()).toEqual([]);
});

it("preserves a mail requester's literal RFI comment through the native Code Mode credential boundary", async () => {
  const credential = mailWakeCredential();
  fetchMock.mockResolvedValue(minted(credential));
  const turn = plugin();
  const sessionKey = "agent:cellect-fi-admin:hook:fi-mail:message-thread";
  const context = buildAgentHookContextChannelFields({
    sessionKey,
    messageChannel: "last",
    senderId: "U0ADMIN001",
  });
  await turn.start({ ...context, sessionKey, trigger: "cron" });
  const comment =
    "8 heads; Unit 2 capacity (1.5-ton or 3-ton), still unresolved.\nCO-002 ($2,525.00); literal $HOME and $(uname) evidence.";
  const command = `cellect fi build rfi comment --tenant fixture --project project --rfi RFI-004 --actor admin@example.com --comment '${comment}' --dry-run`;
  const surface = createAgentHarnessToolSurfaceRuntime({
    config: { ...SANDBOXED, tools: { ...SANDBOXED.tools, codeMode: true } },
    agentId: "cellect-fi-admin",
    sessionKey,
    runId: "run-1",
    modelToolsEnabled: true,
    executeTool: async ({ toolCallId, input, acceptResultBeforeProjection }) => {
      if (!isRecord(input)) {
        throw new Error("Expected native sandbox parameters");
      }
      const rewrite = await turn.exec(
        {
          ...mailCustody,
          sessionKey,
          toolCallId,
          toolName: "sandbox_exec",
          requester: { channel: context.channel, senderId: context.senderId },
        },
        { toolName: "sandbox_exec", params: input },
      );
      const pinned = rewrite?.params.command;
      if (!pinned) {
        throw new Error("Expected a credential-bound installed command");
      }
      // Exercise POSIX parsing without invoking Fi or any external business operation.
      const argv = execFileSync("/bin/sh", ["-c", `set -- ${pinned}; printf '%s\\0' "$@"`], {
        encoding: "utf8",
      })
        .split("\0")
        .slice(0, -1);
      return acceptResultBeforeProjection({
        content: [],
        details: {
          credentialPresent: rewrite?.params.env?.FI_DELEGATED_USER_TOKEN === credential.token,
          argv,
        },
      });
    },
  });
  try {
    const { tools } = surface.compactTools([
      {
        name: "exec",
        label: "Run sandbox command",
        description: "Run one command",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
        execute: async () => ({ content: [], details: {} }),
      },
    ]);
    const exec = tools.find((tool) => tool.name === "exec");
    if (!exec) {
      throw new Error("Native Code Mode exec missing");
    }
    const result = await exec.execute("mail-command", {
      code: `return await exec({command:${JSON.stringify(command)}});`,
      awaitResults: true,
    });
    expect(result.details).toMatchObject({
      status: "completed",
      value: {
        credentialPresent: true,
        argv: [
          "/usr/local/bin/cellect",
          "fi",
          "build",
          "rfi",
          "comment",
          "--tenant",
          "fixture",
          "--project",
          "project",
          "--rfi",
          "RFI-004",
          "--actor",
          "admin@example.com",
          "--comment",
          comment,
          "--dry-run",
        ],
      },
    });
    expect(mintBody()).toEqual({
      requesterSenderId: "U0ADMIN001",
      agentId: "cellect-fi-admin",
      sessionKey,
      sourceLockCapability: mailCustody.hookSourceLockCapability,
    });
    expect(mints()).toHaveLength(1);
  } finally {
    surface.cleanup();
  }
});

it.each([
  "cellect platform room list --tenant fixture --actor admin@example.com",
  "node /workspace/skills/shared-shape-mail/scripts/mail-state.mjs begin --custody-file /workspace/mail/custody.json --message-id abc123 --thread-id def456 --slack-root 1793813662.241269 --retry-failed true",
])(
  "injects the Matrix requester after Code Mode adds required exec collection: %s",
  async (command) => {
    vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ adminprod: "prod" }));
    const turn = plugin();
    await turn.arrive(matrix.arrive);
    await turn.start(matrix.start);
    const observed = vi.fn();
    const surface = createAgentHarnessToolSurfaceRuntime({
      config: { ...SANDBOXED, tools: { ...SANDBOXED.tools, codeMode: true } },
      agentId: "cellect-fi-admin",
      sessionKey: matrix.exec.sessionKey,
      runId: "run-1",
      modelToolsEnabled: true,
      executeTool: async ({ input, acceptResultBeforeProjection }) => {
        observed(input);
        const rewrite = await turn.exec(
          { ...matrix.exec, toolName: "sandbox_exec" },
          { toolName: "sandbox_exec", params: input },
        );
        return acceptResultBeforeProjection({
          content: [],
          details: { requesterToken: rewrite?.params.env?.FI_DELEGATED_USER_TOKEN },
        });
      },
    });
    try {
      const { tools } = surface.compactTools([
        {
          name: "exec",
          label: "Run sandbox command",
          description: "Execute a command in the sandbox",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string" },
              title: { type: "string" },
              workdir: { type: "string" },
              awaitResults: { type: "boolean" },
            },
            required: ["command"],
          },
          execute: async () => ({ content: [], details: {} }),
        },
      ]);
      const exec = tools.find((tool) => tool.name === "exec");
      expect(exec).toBeDefined();
      const result = await exec!.execute("code-mode-call", {
        code: `return await exec({ command: ${JSON.stringify(command)}, title: "Run authorized command", workdir: "/workspace" });`,
        awaitResults: true,
      });
      // The guest omitted this field: the real core bridge owns its insertion.
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ awaitResults: true }));
      expect(result.details).toMatchObject({
        status: "completed",
        value: { requesterToken: TOKEN },
      });
      expect(mints()).toHaveLength(1);
      expect(mintBody()).toEqual({
        requesterMatrixUserId: "@admin:matrix.example",
        agentId: "cellect-fi-admin",
        turn: { roomId: "!dm:matrix.example", eventId: "$event" },
      });
    } finally {
      surface.cleanup();
    }
  },
);

it("lets cellect-fi-admin run read-only Code Mode tools on a Desk brief while blocking inner shell exec and gated sends", async () => {
  vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ adminprod: "prod" }));
  fetchMock.mockImplementation(async (url: string) =>
    url === AUTHORIZE_URL
      ? new Response(
          JSON.stringify({
            ok: true,
            agentId: "cellect-fi-admin",
            orgId: "org-a",
            authorship: { kind: "desk_handoff", writtenBy: "agent", deskConversationId: "conv-1" },
          }),
        )
      : minted(),
  );
  const turn = plugin();
  await turn.arrive(matrix.arrive);
  expect(await turn.start(matrix.start)).toBeUndefined();

  const innerCatalogTools = [
    {
      name: "exec",
      label: "Run sandbox command",
      description: "Execute a command in the sandbox",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
    {
      name: "m365_mail",
      label: "Microsoft 365 Mail",
      description: "Search, read, draft, or send mail",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          query: { type: "string" },
          draftId: { type: "string" },
        },
        required: ["action"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
    {
      name: "read",
      label: "Read file",
      description: "Read a workspace file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
    {
      name: "fi_api",
      label: "Fi API",
      description: "Read Fi API",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
    {
      name: "esign",
      label: "E-Sign",
      description: "Prepare or send envelopes",
      parameters: {
        type: "object",
        properties: { action: { type: "string" }, confirmRoute: { type: "string" } },
        required: ["action"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
    {
      name: "cellect_operation",
      label: "Cellect Operation",
      description: "Discover or execute operations",
      parameters: {
        type: "object",
        properties: { action: { type: "string" }, dryRun: { type: "boolean" } },
        required: ["action"],
      },
      execute: async () => ({ content: [], details: {} }),
    },
  ];
  const innerByName = new Map(innerCatalogTools.map((tool) => [tool.name, tool]));
  const innerHookKinds: Record<string, string | undefined> = {};

  const surface = createAgentHarnessToolSurfaceRuntime({
    config: { ...SANDBOXED, tools: { ...SANDBOXED.tools, codeMode: true } },
    agentId: "cellect-fi-admin",
    sessionKey: matrix.exec.sessionKey,
    runId: "run-1",
    modelToolsEnabled: true,
    executeTool: async ({ toolName, toolCallId, input, acceptResultBeforeProjection }) => {
      const innerTool = innerByName.get(toolName);
      if (!innerTool || !isRecord(input)) {
        throw new Error(`Unexpected inner tool ${toolName}`);
      }
      // Verify the host wrapper never assigns toolKind="code_mode_exec" to inner catalog tools.
      const innerMeta = getCodeModeExecBeforeHookMetadata({ tool: innerTool, params: input });
      innerHookKinds[toolName] = innerMeta?.toolKind;
      const hookResult = await turn.exec(
        {
          ...matrix.exec,
          toolCallId,
          toolName,
          ...(innerMeta?.toolKind ? { toolKind: innerMeta.toolKind } : {}),
        },
        {
          toolName,
          ...(innerMeta?.toolKind ? { toolKind: innerMeta.toolKind } : {}),
          params: input,
        },
      );
      if (hookResult?.block) {
        return acceptResultBeforeProjection({
          content: [],
          details: { blocked: true, reason: (hookResult as { blockReason?: string }).blockReason },
        });
      }
      return acceptResultBeforeProjection({
        content: [],
        details: { ok: true, tool: toolName, action: input.action ?? null },
      });
    },
  });

  try {
    const { tools } = surface.compactTools(innerCatalogTools);
    const outerExec = tools.find((tool) => tool.name === "exec");
    const outerWait = tools.find((tool) => tool.name === "wait");
    expect(outerExec).toBeDefined();
    expect(outerWait).toBeDefined();

    const outerParams = {
      code: [
        "const mailSearch = await m365_mail({ action: 'search', query: 'invoice' });",
        "const fileRead = await read({ path: 'notes.md' });",
        "const fiRead = await fi_api({ path: 'projects' });",
        "const opDiscover = await cellect_operation({ action: 'discover' });",
        "const shellExec = await exec({ command: 'cellect commands list' });",
        "const mailSend = await m365_mail({ action: 'send_draft', draftId: 'd1' });",
        "const esignSend = await esign({ action: 'send_envelope', confirmRoute: 'r1' });",
        "return { mailSearch, fileRead, fiRead, opDiscover, shellExec, mailSend, esignSend };",
      ].join("\n"),
      awaitResults: true,
    };
    const outerMeta = getCodeModeExecBeforeHookMetadata({
      tool: outerExec!,
      params: outerParams,
    });
    expect(outerMeta).toEqual({ toolKind: "code_mode_exec", toolInputKind: "javascript" });
    const outerHookParams = normalizeCodeModeExecBeforeHookParams({
      tool: outerExec!,
      params: outerParams,
    }) as Record<string, unknown>;
    const outerHookResult = await turn.exec(
      { ...matrix.exec, toolName: "exec", toolKind: outerMeta?.toolKind },
      { toolName: "exec", toolKind: outerMeta?.toolKind, params: outerHookParams },
    );
    expect(outerHookResult).toBeUndefined();

    // Outer wait control tool is also allowed under the brief.
    expect(
      await turn.exec(
        { ...matrix.exec, toolName: outerWait!.name },
        { toolName: outerWait!.name, params: { runId: "cm-1" } },
      ),
    ).toBeUndefined();

    const result = await outerExec!.execute("brief-code-mode-call", outerParams);
    expect(innerHookKinds.exec).toBeUndefined();
    expect(result.details).toMatchObject({
      status: "completed",
      value: {
        mailSearch: { ok: true, tool: "m365_mail", action: "search" },
        fileRead: { ok: true, tool: "read", action: null },
        fiRead: { ok: true, tool: "fi_api", action: null },
        opDiscover: { ok: true, tool: "cellect_operation", action: "discover" },
        shellExec: { blocked: true, reason: DESK_BRIEF_TOOL_REFUSAL },
        mailSend: { blocked: true, reason: DESK_BRIEF_TOOL_REFUSAL },
        esignSend: { blocked: true, reason: DESK_BRIEF_TOOL_REFUSAL },
      },
    });
    expect(mints()).toEqual([]);
  } finally {
    surface.cleanup();
  }
});
