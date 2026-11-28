import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { connectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";

// Opt in only against the disposable loopback Tuwunel from cellect-threads'
// test harness. This synthetic secret is part of that public test fixture.
const port = process.env.OPENCLAW_TEST_REAL_MATRIX_PORT;
const secret = "cellect-threads-integration-test-shared-secret";
const enabled = Boolean(port);
const base = `http://127.0.0.1:${port}`;
const clientBase = "/_matrix/client/v3";
async function request<T>(
  endpoint: string,
  options: { token?: string; method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(base + endpoint, {
    method: options.method ?? "GET",
    headers: {
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { "content-type": "application/json" } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!response.ok) {
    throw new Error(`Matrix ${endpoint} returned ${response.status}: ${await response.text()}`);
  }
  return response.json() as Promise<T>;
}
async function register(name: string, admin: boolean) {
  const { nonce } = await request<{ nonce: string }>("/_synapse/admin/v1/register");
  const password = randomBytes(24).toString("hex");
  const mac = createHmac("sha1", secret)
    .update(`${nonce}\0${name}\0${password}\0${admin ? "admin" : "notadmin"}`)
    .digest("hex");
  const result = await request<{ user_id: string; access_token: string }>(
    "/_synapse/admin/v1/register",
    { method: "POST", body: { nonce, username: name, password, admin, mac } },
  );
  return { userId: result.user_id, token: result.access_token };
}

describe.runIf(enabled)("voice gateway with a real isolated Matrix homeserver", () => {
  let instance: OpenClawTestInstance | undefined;
  let fixture: string | undefined;
  const clients: Array<{ stop(): void }> = [];
  afterAll(async () => {
    for (const client of clients) {
      client.stop();
    }
    await instance?.cleanup();
    if (fixture) {
      await rm(fixture, { recursive: true, force: true });
    }
  });
  it(
    "publishes one speaker-bound transcript into the selected real Matrix thread",
    { timeout: 180_000 },
    async () => {
      if (!port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
        throw new Error("A valid loopback test Matrix port is required");
      }
      const suffix = randomBytes(4).toString("hex");
      const bot = await register(`voicebot${suffix}`, true);
      const speaker = await register(`speaker${suffix}`, false);
      const { room_id: room } = await request<{ room_id: string }>(`${clientBase}/createRoom`, {
        token: bot.token,
        method: "POST",
        body: {
          preset: "private_chat",
          invite: [speaker.userId],
          is_direct: true,
        },
      });
      await request(`${clientBase}/join/${encodeURIComponent(room)}`, {
        token: speaker.token,
        method: "POST",
        body: {},
      });
      const root = await request<{ event_id: string }>(
        `${clientBase}/rooms/${encodeURIComponent(room)}/send/m.room.message/start`,
        {
          token: speaker.token,
          method: "PUT",
          body: { msgtype: "m.text", body: "start voice" },
        },
      );
      fixture = await mkdtemp(path.join(os.tmpdir(), "composer-real-voice-"));
      const plugin = path.join(fixture, "plugin");
      await mkdir(plugin, { recursive: true });
      await writeFile(
        path.join(plugin, "openclaw.plugin.json"),
        JSON.stringify({
          id: "real-matrix-talk-test",
          name: "Real Matrix Talk Test",
          activation: { onStartup: true },
          configSchema: { type: "object" },
        }),
      );
      await writeFile(
        path.join(plugin, "index.mjs"),
        `export default { id:'real-matrix-talk-test', register(api) { api.registerRealtimeVoiceProvider({
      id:'real-matrix-talk-test', label:'Simulated voice provider', capabilities:{transports:['gateway-relay'],inputAudioFormats:['pcm16-24khz'],outputAudioFormats:['pcm16-24khz'],supportsToolCalls:true}, isConfigured:()=>true,
      createBridge(req) { let connected=false; return {async connect(){connected=true;req.onReady?.()},sendAudio(){req.onTranscript?.('user','isolated real Matrix voice question',true)},setMediaTimestamp(){},submitToolResult(){},acknowledgeMark(){},close(){connected=false;req.onClose?.('client-close')},isConnected(){return connected}} }
    }) }};`,
      );
      const config = {
        agents: { entries: { "voice-agent": {} } },
        bindings: [{ agentId: "voice-agent", match: { channel: "matrix", accountId: "default" } }],
        channels: {
          matrix: {
            enabled: true,
            homeserver: base,
            userId: bot.userId,
            accessToken: bot.token,
            encryption: false,
            network: { dangerouslyAllowPrivateNetwork: true },
          },
        },
        talk: {
          realtime: {
            provider: "real-matrix-talk-test",
            providers: { "real-matrix-talk-test": {} },
          },
        },
        plugins: {
          enabled: true,
          allow: ["matrix", "real-matrix-talk-test"],
          load: { paths: [plugin] },
          entries: { matrix: { enabled: true }, "real-matrix-talk-test": { enabled: true } },
          slots: { memory: "none" },
        },
      } satisfies OpenClawConfig;
      instance = await createOpenClawTestInstance({
        name: "real-matrix-talk",
        config,
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_SKIP_CHANNELS: undefined,
          OPENCLAW_SKIP_PROVIDERS: undefined,
          MATRIX_HOMESERVER: base,
          MATRIX_USER_ID: bot.userId,
          MATRIX_ACCESS_TOKEN: bot.token,
        },
      });
      await instance.startGateway();
      const server = await connectGatewayClient({
        url: instance.url,
        token: instance.gatewayToken,
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      const browser = await connectGatewayClient({
        url: instance.url,
        token: instance.gatewayToken,
        role: "operator",
        scopes: ["operator.read", "operator.write"],
      });
      clients.push(server, browser);
      const binding = await vi.waitFor(
        () =>
          server.request<{ binding: string }>("talk.binding.resolve", {
            roomId: room,
            threadRootEventId: root.event_id,
            agentMxid: bot.userId,
            speakerMxid: speaker.userId,
          }),
        { timeout: 20_000, interval: 200 },
      );
      const voice = await browser.request<{ sessionId: string }>("talk.session.create", {
        mode: "realtime",
        transport: "gateway-relay",
        binding: binding.binding,
      });
      await expect(
        browser.request("talk.session.create", {
          mode: "realtime",
          transport: "gateway-relay",
          binding: binding.binding,
        }),
      ).rejects.toThrow();
      await browser.request("talk.session.appendAudio", {
        sessionId: voice.sessionId,
        audioBase64: "AAA=",
        timestamp: 1,
      });
      let found: Array<{ sender: string; content: Record<string, unknown> }> = [];
      await vi.waitFor(
        async () => {
          const timeline = await request<{ chunk: typeof found }>(
            `${clientBase}/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=50`,
            { token: speaker.token },
          );
          found = timeline.chunk.filter(
            (event) => event.content?.["com.openclaw.voice_transcript"],
          );
          expect(found).toHaveLength(1);
        },
        { timeout: 30_000, interval: 500 },
      );
      expect(found[0]).toMatchObject({
        sender: bot.userId,
        content: {
          body: "isolated real Matrix voice question",
          "com.openclaw.voice_transcript": { role: "user", speakerMxid: speaker.userId },
          "m.relates_to": { rel_type: "m.thread", event_id: root.event_id },
        },
      });
      await browser.request("talk.session.close", { sessionId: voice.sessionId });
    },
  );
});
