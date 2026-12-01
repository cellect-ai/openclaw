import fs from "node:fs";
import type {
  AnyAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import fiUserPlugin from "./index.js";
import { BRIEF_ALLOWED } from "./matrix-entitlements.policy.js";
import { DEPRECATED_TOOL_ALIASES, isTool, toolNames } from "./tool-aliases.js";

type ToolFactory = (context: OpenClawPluginToolContext) => AnyAgentTool[] | null;

const runtimeConfig = {
  plugins: {
    entries: {
      "fi-user": {
        config: {
          baseUrl: "https://fi.example.test",
          brokerTokenEnv: "TEST_BROKER_TOKEN",
          tenantOrgId: "org-shape",
          gamBinary: "/opt/gam",
          gamConfigDir: "/opt/gam-config",
        },
      },
    },
  },
};

function toolFactory(): ToolFactory {
  const registrations: Array<{ create: ToolFactory }> = [];
  fiUserPlugin.register?.(
    createTestPluginApi({
      id: "cellect",
      name: "Fi User Delegation",
      config: runtimeConfig,
      runtime: {
        channel: { runtimeContexts: { register: vi.fn() } },
      } as unknown as OpenClawPluginApi["runtime"],
      registerTool: (tool) => registrations.push(tool as { create: ToolFactory }),
    }),
  );
  expect(registrations).toHaveLength(1);
  return registrations[0]!.create;
}

function context(overrides: Partial<OpenClawPluginToolContext> = {}): OpenClawPluginToolContext {
  return {
    agentId: "cellect-fi-user",
    messageChannel: "slack",
    requesterSenderId: "U12345678",
    getRuntimeConfig: () => runtimeConfig,
    ...overrides,
  } as OpenClawPluginToolContext;
}

const memberSlack = context();
const memberMatrixDesk = context({
  messageChannel: "matrix",
  agentAccountId: "fi-user",
  requesterSenderId: "@member:threads.example",
  nativeChannelId: "!desk:threads.example",
});
const admin = context({ agentId: "cellect-fi-admin" });

/** Every name the plugin registers, new names first, then each alias once. */
const EXPECTED = {
  memberSlack: [
    "sheets",
    "fi_api",
    "fi_user_gmail",
    "fi_user_gdrive",
    "rooms",
    "files",
    "esign",
    "cellect_operation",
    "request_admin_action",
    "sheets:fi_workbook",
    "fi_api:fi_user_api",
    "rooms:fi_user_dataroom",
    "files:fi_user_deliver_file",
    "esign:fi_user_esign",
  ],
  memberMatrixDesk: [
    "fi_api",
    "fi_user_gmail",
    "fi_user_gdrive",
    "rooms",
    "files",
    "esign",
    "cellect_operation",
    "request_admin_action",
    "desk_mail_items",
    "desk_work_items",
    "desk_agent_profile",
    "desk_review_sources",
    "desk_handoff",
    "fi_api:fi_user_api",
    "rooms:fi_user_dataroom",
    "files:fi_user_deliver_file",
    "esign:fi_user_esign",
    "desk_mail_items:fi_user_mail_items",
    "desk_work_items:fi_user_work_items",
    "desk_agent_profile:fi_user_agent_profile",
    "desk_review_sources:fi_user_review_sources",
    "desk_handoff:fi_user_desk_handoff",
  ],
  admin: [
    "threads_read",
    "cellect_operation",
    "threads_read:read_conversation",
    "cellect_operation:fi_admin_operation",
  ],
};

/** `name` for a tool, `new:old` for an alias, resolved by identity of the handler. */
function describeTools(tools: AnyAgentTool[]): string[] {
  return tools.map((tool) => {
    const newName = DEPRECATED_TOOL_ALIASES[tool.name];
    if (!newName) {
      return tool.name;
    }
    const target = tools.find((candidate) => candidate.name === newName);
    expect(target, `${tool.name} aliases a registered ${newName}`).toBeDefined();
    expect(tool.execute).toBe(target!.execute);
    expect(tool.parameters).toBe(target!.parameters);
    expect(tool.description).toBe(
      `Deprecated alias of ${newName}: the same tool and parameters. Use ${newName} when it is available.`,
    );
    return `${newName}:${tool.name}`;
  });
}

describe("fi-user tool names and their one-release aliases (A2)", () => {
  it("maps each old name to a distinct new name", () => {
    expect(DEPRECATED_TOOL_ALIASES).toEqual({
      fi_user_api: "fi_api",
      guest_api: "access_api",
      fi_user_dataroom: "rooms",
      fi_user_esign: "esign",
      fi_workbook: "sheets",
      read_conversation: "threads_read",
      fi_user_deliver_file: "files",
      fi_admin_operation: "cellect_operation",
      fi_user_agent_profile: "desk_agent_profile",
      fi_user_work_items: "desk_work_items",
      fi_user_desk_handoff: "desk_handoff",
      fi_user_review_sources: "desk_review_sources",
      fi_user_review_report: "desk_review_report",
      fi_user_mail_items: "desk_mail_items",
    });
    const newNames = Object.values(DEPRECATED_TOOL_ALIASES);
    expect(new Set(newNames).size).toBe(newNames.length);
    for (const [oldName, newName] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
      expect(isTool(oldName, newName)).toBe(true);
      expect(isTool(newName, newName)).toBe(true);
      expect(toolNames(newName)).toEqual([newName, oldName]);
    }
    expect(isTool("fi_user_gmail", "fi_api")).toBe(false);
  });

  it.each(Object.entries({ memberSlack, memberMatrixDesk, admin }))(
    "registers every name exactly once with its alias for %s",
    (key, ctx) => {
      vi.stubEnv("TEST_BROKER_TOKEN", "broker-token");
      const tools = toolFactory()(ctx) ?? [];
      const names = tools.map((tool) => tool.name);
      expect(new Set(names).size).toBe(names.length);
      expect(describeTools(tools)).toEqual(EXPECTED[key as keyof typeof EXPECTED]);
    },
  );

  it("gives the member agent's operation tool no administrator alias", () => {
    const names = (toolFactory()(memberSlack) ?? []).map((tool) => tool.name);
    expect(names).toContain("cellect_operation");
    expect(names).not.toContain("fi_admin_operation");
  });

  it("declares every new name and every alias in the manifest", () => {
    const manifest = JSON.parse(
      fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"),
    ) as { contracts: { tools: string[] } };
    const declared = manifest.contracts.tools;
    expect(new Set(declared).size).toBe(declared.length);
    for (const [oldName, newName] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
      expect(declared).toContain(oldName);
      expect(declared).toContain(newName);
    }
  });

  it("holds an alias to its new name's Desk brief rule", () => {
    for (const [oldName, newName] of Object.entries(DEPRECATED_TOOL_ALIASES)) {
      expect(BRIEF_ALLOWED[oldName]).toBe(BRIEF_ALLOWED[newName]);
    }
    expect(BRIEF_ALLOWED.fi_api).toBe(true);
    expect(BRIEF_ALLOWED.cellect_operation).toBeTypeOf("function");
  });
});
