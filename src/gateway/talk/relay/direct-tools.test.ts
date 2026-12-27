import { describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import type { PluginTalkDirectToolRegistration } from "../../../talk/direct-tools.js";
import { useRelayFixtures } from "./fixture.test-support.js";

describe("Talk relay direct tools", () => {
  const openRelay = useRelayFixtures();

  it("executes registered direct tools server-side without sending a working response", async () => {
    let onToolCall: ((toolCall: { itemId: string; callId: string; name: string; args: unknown }) => void) | undefined;
    const submitToolResult = vi.fn(async () => {});
    const provider: RealtimeVoiceProviderPlugin = {
      id: "direct-test",
      label: "Direct Test",
      isConfigured: () => true,
      createBridge: (req) => {
        onToolCall = req.onToolCall;
        return {
          connect: async () => {},
          sendAudio: () => {},
          setMuted: () => {},
          sendUserMessage: () => {},
          triggerGreeting: () => {},
          submitToolResult,
          acknowledgeMark: () => {},
          close: async () => {},
          isConnected: () => true,
          supportsToolResultContinuation: true,
        };
      },
    };
    const execute = vi.fn(async ({ args }: { args: Record<string, unknown> }) => ({
      ok: true,
      action: args.action,
      entity_id: "timer.vista_speaker_1",
    }));
    const directTool: PluginTalkDirectToolRegistration = {
      pluginId: "vista-ha-timer",
      tool: {
        type: "function",
        name: "ha_timer",
        description: "Control HA timers",
        parameters: { type: "object", properties: { action: { type: "string" } } },
      },
      execute,
    };
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const { relay } = await openRelay({
      key: "agent:vista-main:pispeaker",
      provider,
      tools: [directTool.tool],
      directTools: new Map([[directTool.tool.name, directTool]]),
      context: {
        ...((await import("../../server-request-context.js")).createGatewayRequestContext(
          (await import("../../server-request-context.test-support.js")).makeContextParams(),
        )),
        broadcastToConnIds: (event, payload) => {
          broadcasts.push({ event, payload });
        },
      },
    });

    onToolCall?.({
      itemId: "item-1",
      callId: "call-1",
      name: "ha_timer",
      args: { action: "start", duration_seconds: 10 },
    });

    await vi.waitFor(() => {
      expect(submitToolResult).toHaveBeenCalledTimes(1);
    });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "vista-main",
        callId: "call-1",
        args: { action: "start", duration_seconds: 10 },
      }),
    );
    expect(submitToolResult).toHaveBeenCalledWith(
      "call-1",
      { ok: true, action: "start", entity_id: "timer.vista_speaker_1" },
      undefined,
    );
    expect(relay.toolCalls.isProviderCompleted("call-1")).toBe(true);
    expect(relay.toolCalls.isAgentCompleted("call-1")).toBe(true);
    const talkPayloads = broadcasts
      .filter((entry) => entry.event === "talk.event")
      .map((entry) => entry.payload as { type?: string; name?: string; callId?: string });
    expect(talkPayloads.some((p) => p.type === "toolCall" && p.name === "ha_timer")).toBe(true);
    expect(talkPayloads.some((p) => p.type === "toolResult" && p.callId === "call-1")).toBe(true);
  });
});
