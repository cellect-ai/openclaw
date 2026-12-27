import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeAgentId } from "../routing/session-key.js";
import type { OpenClawConfig } from "../config/types.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "./agent-consult-tool.js";
import { REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME } from "./agent-run-control-shared.js";
import type { RealtimeVoiceTool } from "./provider-types.js";

export const RESERVED_TALK_DIRECT_TOOL_NAMES = new Set<string>([
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
]);

export type RealtimeVoiceDirectToolContext = {
  agentId: string;
  sessionKey: string;
  relaySessionId: string;
  callId: string;
  args: Record<string, unknown>;
  cfg?: OpenClawConfig;
  signal?: AbortSignal;
};

export type RealtimeVoiceDirectToolRegistration = {
  tool: RealtimeVoiceTool;
  /** Optional list of agent IDs allowed to see and execute this tool. Omit for all agents. */
  agentIds?: readonly string[];
  /** Optional concise prompt guidance appended to realtime Talk instructions when active. */
  instructions?: string;
  /** Execution timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  execute: (ctx: RealtimeVoiceDirectToolContext) => Promise<unknown> | unknown;
};

export type PluginTalkDirectToolRegistration = RealtimeVoiceDirectToolRegistration & {
  pluginId: string;
};

export type ResolvedTalkDirectTools = {
  tools: RealtimeVoiceTool[];
  byName: Map<string, PluginTalkDirectToolRegistration>;
  instructions?: string;
};

function matchesAgentScope(agentIds: readonly string[] | undefined, agentId: string): boolean {
  if (!agentIds || agentIds.length === 0) {
    return true;
  }
  const normalizedTarget = normalizeAgentId(agentId);
  return agentIds.some((candidate) => normalizeAgentId(candidate) === normalizedTarget);
}

export function resolveTalkDirectToolsForAgent(
  registrations: readonly PluginTalkDirectToolRegistration[] | undefined,
  agentId: string,
): ResolvedTalkDirectTools {
  const tools: RealtimeVoiceTool[] = [];
  const byName = new Map<string, PluginTalkDirectToolRegistration>();
  const instructionBlocks: string[] = [];
  if (!registrations || registrations.length === 0) {
    return { tools, byName };
  }
  for (const entry of registrations) {
    const name = normalizeOptionalString(entry.tool?.name);
    if (!name || RESERVED_TALK_DIRECT_TOOL_NAMES.has(name) || byName.has(name)) {
      continue;
    }
    if (!matchesAgentScope(entry.agentIds, agentId)) {
      continue;
    }
    byName.set(name, entry);
    tools.push(entry.tool);
    const note = normalizeOptionalString(entry.instructions);
    if (note) {
      instructionBlocks.push(note);
    }
  }
  return {
    tools,
    byName,
    ...(instructionBlocks.length > 0 ? { instructions: instructionBlocks.join("\n") } : {}),
  };
}
