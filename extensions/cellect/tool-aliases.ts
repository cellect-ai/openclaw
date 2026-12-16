import type { AnyAgentTool } from "openclaw/plugin-sdk/core";

/**
 * Old tool name -> new tool name (agent access plan, unit A2). For one release
 * each old name is registered again as an alias of the new tool, so skills and
 * allowlists that still name it keep working; A2-R removes this map once the
 * gateways' logs show no call to an old name.
 */
export const DEPRECATED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  fi_user_api: "fi_api",
  guest_api: "access_api",
  fi_user_dataroom: "rooms",
  fi_user_esign: "esign",
  fi_workbook: "sheets",
  read_conversation: "threads_read",
  fi_user_deliver_file: "files",
  // Only the administrator's operation tool had this name; the member agent's
  // tool was born `cellect_operation` and gets no alias.
  fi_admin_operation: "cellect_operation",
  fi_user_agent_profile: "desk_agent_profile",
  fi_user_work_items: "desk_work_items",
  fi_user_desk_handoff: "desk_handoff",
  fi_user_review_sources: "desk_review_sources",
  fi_user_review_report: "desk_review_report",
  fi_user_mail_items: "desk_mail_items",
};

const ALIASES_BY_NEW_NAME = new Map(
  Object.entries(DEPRECATED_TOOL_ALIASES).map(([oldName, newName]) => [newName, oldName]),
);

/** Tools that must not get an alias although they carry an aliased new name. */
const UNALIASED = new WeakSet<AnyAgentTool>();

export function withoutDeprecatedAlias<T extends AnyAgentTool>(tool: T): T {
  UNALIASED.add(tool);
  return tool;
}

/** Both the new name and its alias, for name checks during the window. */
export function toolNames(newName: string): readonly string[] {
  const oldName = ALIASES_BY_NEW_NAME.get(newName);
  return oldName ? [newName, oldName] : [newName];
}

/** True when `toolName` is `newName` or its deprecated alias. */
export function isTool(toolName: string, newName: string): boolean {
  return toolName === newName || DEPRECATED_TOOL_ALIASES[toolName] === newName;
}

/** The deprecated alias of a tool: the same handler under the old name. */
export function deprecatedAlias(tool: AnyAgentTool, oldName: string): AnyAgentTool {
  return {
    ...tool,
    name: oldName,
    description: `Deprecated alias of ${tool.name}: the same tool and parameters. Use ${tool.name} when it is available.`,
  };
}

/** Appends, after the tools, the alias of each tool that has one. */
export function withDeprecatedAliases(tools: AnyAgentTool[]): AnyAgentTool[] {
  const aliases = tools.flatMap((tool) => {
    const oldName = ALIASES_BY_NEW_NAME.get(tool.name);
    return oldName && !UNALIASED.has(tool) ? [deprecatedAlias(tool, oldName)] : [];
  });
  return [...tools, ...aliases];
}

/** Wraps a tool factory so every tool it creates also answers to its old name. */
export function withDeprecatedToolAliases<C>(
  create: (context: C) => AnyAgentTool[] | null,
): (context: C) => AnyAgentTool[] | null {
  return (context) => {
    const tools = create(context);
    return tools ? withDeprecatedAliases(tools) : tools;
  };
}
