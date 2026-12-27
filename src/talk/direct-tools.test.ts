import { describe, expect, it, vi } from "vitest";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "./agent-consult-tool.js";
import { REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME } from "./agent-run-control-shared.js";
import {
  resolveTalkDirectToolsForAgent,
  type PluginTalkDirectToolRegistration,
} from "./direct-tools.js";

function makeRegistration(
  name: string,
  overrides?: Partial<PluginTalkDirectToolRegistration>,
): PluginTalkDirectToolRegistration {
  return {
    pluginId: "test-plugin",
    tool: {
      type: "function",
      name,
      description: `Test tool ${name}`,
      parameters: { type: "object", properties: {} },
    },
    execute: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

describe("resolveTalkDirectToolsForAgent", () => {
  it("filters direct tools by agentIds and merges instructions", () => {
    const resolved = resolveTalkDirectToolsForAgent(
      [
        makeRegistration("ha_timer", {
          agentIds: ["vista-main"],
          instructions: "Use ha_timer directly for timers.",
        }),
        makeRegistration("global_ping", {
          instructions: "Use global_ping for pings.",
        }),
        makeRegistration("archive_only", {
          agentIds: ["archive-main"],
          instructions: "Archive only.",
        }),
      ],
      "vista-main",
    );

    expect(resolved.tools.map((tool) => tool.name)).toEqual(["ha_timer", "global_ping"]);
    expect([...resolved.byName.keys()]).toEqual(["ha_timer", "global_ping"]);
    expect(resolved.instructions).toBe(
      "Use ha_timer directly for timers.\nUse global_ping for pings.",
    );
  });

  it("ignores reserved consult/control names and duplicate tool names", () => {
    const first = makeRegistration("ha_timer", { pluginId: "first" });
    const duplicate = makeRegistration("ha_timer", { pluginId: "second" });
    const resolved = resolveTalkDirectToolsForAgent(
      [
        makeRegistration(REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME),
        makeRegistration(REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME),
        first,
        duplicate,
      ],
      "vista-main",
    );

    expect(resolved.tools.map((tool) => tool.name)).toEqual(["ha_timer"]);
    expect(resolved.byName.get("ha_timer")?.pluginId).toBe("first");
  });
});
