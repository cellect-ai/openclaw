// Proof-only cross-repository integration. The fixture is the exact requester
// plugin from infra d762f60; Fi-user is loaded from this OpenClaw source tree.
// Neither register() nor any retained factory is called directly by this test.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { resolveOpenClawPluginToolInputs } from "../agents/openclaw-tools.plugin-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createHookRunner } from "./hooks.js";
import { clearPluginHostRuntimeState } from "./host-hook-runtime.js";
import { loadPluginRegistryHandle } from "./loader.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { disposePluginRegistryInstances, resetPluginRuntimeStateForTest } from "./runtime.js";
import { withPluginRuntimeRegistryScope } from "./runtime/gateway-request-scope.js";
import { resolvePluginTools } from "./tools.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const fiSource = path.join(repo, "extensions/fi-user");
const requesterSource = path.join(repo, "test/fixtures/requester-google-voice-loader");
const names = ["m365_mail", "requester_gdrive", "requester_gmail"];
const agentId = "cellect-fi-admin",
  email = "speaker@example.com",
  sender = "@speaker:matrix.test",
  other = "@other:matrix.test";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("discovers and loads actual Fi/requester plugins and resolves text/voice tools with current requester authority", async () => {
  await withOpenClawTestState(
    {
      prefix: "requester-loader-proof-",
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        VOICE_BROKER: "synthetic-broker",
        FI_THREADS_ENV_BY_ACCOUNT: JSON.stringify({ admin: "prod" }),
      },
    },
    async (state) => {
      let registry;
      const graph = [],
        proofs = [],
        observations = [];
      const revoked = new Set();
      const cache = state.path("cache.json"),
        gam = state.path("gam");
      const gamLog = state.path("gam-calls.jsonl");
      await fs.writeFile(
        gam,
        `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(gamLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stdout.write("id,name\\nfixture,synthetic\\n");
`,
        { mode: 0o700 },
      );
      const googleCalls = async () => {
        try {
          return (await fs.readFile(gamLog, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        } catch (error) {
          if (error.code === "ENOENT") return [];
          throw error;
        }
      };
      await fs.writeFile(
        cache,
        JSON.stringify({
          _cacheEnvelope: true,
          data: JSON.stringify({
            AccessToken: {
              one: {
                client_id: "client",
                target: "Mail.Read",
                expires_on: "9999999999",
                secret: "synthetic-access",
              },
            },
            RefreshToken: { one: { client_id: "client", secret: "synthetic-refresh" } },
          }),
        }),
      );
      const config = {
        agents: {
          ownership: "explicit",
          defaults: { systemAgent: { agentId } },
          entries: { [agentId]: { workspace: state.workspaceDir } },
        },
        plugins: {
          enabled: true,
          allow: ["fi-user", "cellect-requester-google"],
          load: { paths: [fiSource, requesterSource] },
          slots: { memory: "none" },
          entries: {
            "fi-user": {
              enabled: true,
              hooks: { allowConversationAccess: true },
              config: {
                baseUrl: "https://fi.test/fi",
                brokerTokenEnv: "VOICE_BROKER",
                matrixTenantOrgId: "tenant",
              },
            },
            "cellect-requester-google": {
              enabled: true,
              config: {
                agents: [agentId],
                requesters: {},
                gamBinary: gam,
                gamConfigDir: state.root,
                auditLog: state.path("google-audit"),
                ownedAccountProfiles: {
                  [email]: {
                    approval: {
                      method: "operator-approved",
                      approvedBy: "operator@example.com",
                      approvedAt: "2026-10-21",
                      source: "synthetic fixture",
                    },
                    googleAccounts: [email],
                    aliases: [],
                  },
                },
                m365Mail: {
                  agents: [agentId],
                  requesters: {},
                  superadminOwners: [],
                  crossMailboxDomains: [],
                  auditLog: state.path("m365-audit"),
                  connections: {
                    [email]: { clientId: "client", tenantId: "tenant", tokenCachePath: cache },
                  },
                },
              },
            },
          },
        },
      };
      await state.writeConfig(config);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, init) => {
          if (url === "https://fi.test/fi/api/threads/agent-authorize") {
            const input = JSON.parse(init.body);
            proofs.push(input);
            const identity =
              input.speakerMxid ?? (input.eventId?.endsWith("-other") ? other : sender);
            if (revoked.has(identity)) return new Response("{}", { status: 403 });
            return new Response(
              JSON.stringify({
                ok: true,
                agentId,
                orgId: "tenant",
                ...(input.googleRequester
                  ? {
                      googleRequester: {
                        matrixUserId: identity,
                        email: identity === other ? "other@example.com" : email,
                        policy: "own-accounts",
                        tier: "admin",
                      },
                    }
                  : {}),
              }),
            );
          }
          if (typeof url === "string" && url.startsWith("https://graph.microsoft.com/v1.0/me?")) {
            graph.push(url);
            return new Response(
              JSON.stringify({
                mail: email,
                userPrincipalName: email,
                proxyAddresses: ["SMTP:" + email, "smtp:alias@example.com"],
                otherMails: ["contact@example.net"],
              }),
            );
          }
          throw new Error("Unexpected synthetic network destination");
        }),
      );
      try {
        registry = loadPluginRegistryHandle({
          config,
          workspaceDir: state.workspaceDir,
          env: process.env,
          onlyPluginIds: ["fi-user", "cellect-requester-google"],
          cache: false,
          activate: false,
          runtimeSideEffects: false,
          preferBuiltPluginArtifacts: false,
        });
        for (const [id, root] of [
          ["fi-user", fiSource],
          ["cellect-requester-google", requesterSource],
        ]) {
          const record = registry.plugins.find((x) => x.id === id);
          expect(record, JSON.stringify(registry.diagnostics)).toBeDefined();
          expect(record.status, JSON.stringify(registry.diagnostics)).toBe("loaded");
          expect(record.source.startsWith(root)).toBe(true);
        }
        expect(registry.tools.some((x) => x.pluginId === "fi-user")).toBe(true);
        expect(registry.tools.some((x) => x.pluginId === "cellect-requester-google")).toBe(true);
        const hooks = createHookRunner(registry);
        const scoped = (fn) => withPluginRuntimeRegistryScope(registry, fn);
        const admission = (mode, runId, who = sender) => ({
          runId,
          agentId,
          accountId: "admin",
          channel: "matrix",
          trigger: "user",
          senderId: who,
          chatId: "!room:matrix.test:thread:$root",
          sessionKey: `agent:${agentId}:matrix:channel:!room:matrix.test:thread:$root`,
          channelContext: {
            sender: { id: who },
            chat: {
              id: "!room:matrix.test",
              ...(mode === "voice"
                ? { talkThreadRootEventId: "$root" }
                : { eventId: who === other ? "$text-other" : "$text-speaker" }),
            },
          },
        });
        const admit = async (ctx) =>
          expect(
            await scoped(() =>
              hooks.runBeforeAgentReply({ cleanedBody: "Synthetic safe account discovery" }, ctx),
            ),
          ).toBeUndefined();
        const resolve = (ctx) => {
          const { context } = resolveOpenClawPluginToolInputs({
            options: {
              config,
              runId: ctx.runId,
              agentSessionKey: ctx.sessionKey,
              agentChannel: "matrix",
              agentAccountId: ctx.accountId,
              nativeChannelId: "!room:matrix.test",
              currentMessageId: ctx.channelContext.chat.eventId,
              requesterSenderId: ctx.senderId,
              workspaceDir: state.workspaceDir,
            },
          });
          return scoped(() =>
            resolvePluginTools({
              context,
              runtimeRegistry: registry,
              toolAllowlist: names,
              assertInvocationCurrent: () => {},
              env: process.env,
            }),
          );
        };
        const before = (ctx, toolName) =>
          scoped(() =>
            hooks.runBeforeToolCall(
              { toolName, params: { action: "account" } },
              {
                runId: ctx.runId,
                agentId,
                sessionKey: ctx.sessionKey,
                toolName,
                requester: { channel: "matrix", senderId: ctx.senderId, accountId: ctx.accountId },
              },
            ),
          );
        for (const mode of ["text", "voice"]) {
          const ctx = admission(mode, `loader-${mode}`);
          await admit(ctx);
          const tools = resolve(ctx);
          expect(tools.map((x) => x.name).sort()).toEqual(names);
          const mail = tools.find((x) => x.name === "m365_mail");
          expect((await before(ctx, "m365_mail"))?.block).not.toBe(true);
          const result = (await scoped(() => mail.execute("account", { action: "account" })))
            .details;
          expect(result.mailbox).toBe(email);
          expect(result.aliases).toEqual(["alias@example.com"]);
          expect(result.otherContactEmails).toEqual(["contact@example.net"]);
          for (const tool of tools.filter((x) => x.name !== "m365_mail")) {
            expect((await before(ctx, tool.name))?.block).not.toBe(true);
            const googleResult = await scoped(() =>
              tool.execute("search", { action: "search", query: "synthetic" }),
            );
            expect(googleResult.details.mailbox).toBe(email);
          }
          const concurrent = admission(mode, `loader-${mode}-other`, other);
          await admit(concurrent);
          const otherTools = resolve(concurrent);
          expect(otherTools.map((x) => x.name).sort()).toEqual(names);
          const beforeConcurrent = graph.length;
          await expect(
            scoped(() =>
              otherTools
                .find((x) => x.name === "m365_mail")
                .execute("other", { action: "account" }),
            ),
          ).rejects.toThrow("not connected");
          const beforeGoogleConcurrent = (await googleCalls()).length;
          for (const tool of otherTools)
            await expect(
              scoped(() =>
                tool.execute(
                  "cross-mailbox",
                  tool.name === "m365_mail"
                    ? { action: "account", targetMailbox: email }
                    : { action: "search", query: "synthetic", targetMailbox: email },
                ),
              ),
            ).rejects.toThrow();
          expect((await googleCalls()).length).toBe(beforeGoogleConcurrent);
          expect(graph.length).toBe(beforeConcurrent);
          await scoped(() => mail.execute("original", { action: "account" }));
          const wrong = { ...ctx, runId: concurrent.runId };
          const wrongTools = resolve(wrong);
          if (mode === "voice") expect(wrongTools).toEqual([]);
          else {
            // Text has a genuine event but may not reuse the other run's admission.
            expect((await before(wrong, "m365_mail"))?.block).toBe(true);
          }
          revoked.add(sender);
          const beforeRevoked = graph.length;
          const beforeGoogleRevoked = (await googleCalls()).length;
          expect((await before(ctx, "m365_mail"))?.block).toBe(true);
          for (const tool of tools)
            await expect(
              scoped(() =>
                tool.execute(
                  "revoked",
                  tool.name === "m365_mail"
                    ? { action: "account" }
                    : { action: "search", query: "synthetic" },
                ),
              ),
            ).rejects.toThrow();
          expect(graph.length).toBe(beforeRevoked);
          expect((await googleCalls()).length).toBe(beforeGoogleRevoked);
          if (mode === "voice") expect(resolve(ctx)).toEqual([]);
          revoked.clear();
          observations.push({
            mode,
            toolNames: names,
            ownAccountDiscovery: true,
            googleReadExecuted: true,
            concurrentOtherMailboxRejected: true,
            mismatchedRunRejected: true,
            revokedRejected: true,
          });
        }
        const gamCalls = await googleCalls();
        expect(gamCalls).toHaveLength(4);
        expect(gamCalls.every((args) => args[3] === "user" && args[4] === email)).toBe(true);
        expect(graph.length).toBeGreaterThan(0);
        expect(graph.every((url) => url.includes("/me?") && !url.includes("/messages"))).toBe(true);
        expect(
          proofs.some(
            (x) =>
              x.mode === "voice" &&
              x.speakerMxid === sender &&
              x.threadRootEventId === "$root" &&
              !("eventId" in x),
          ),
        ).toBe(true);
        expect(proofs.some((x) => x.eventId === "$text-speaker" && !("mode" in x))).toBe(true);
        console.info(
          "REQUESTER_LOADER_PROOF " +
            JSON.stringify({
              entryPoint: "resolvePluginTools",
              loaded: registry.plugins
                .filter((x) => ["fi-user", "cellect-requester-google"].includes(x.id))
                .map((x) => ({ id: x.id, status: x.status, source: x.source })),
              observations,
              graphRequests: graph.length,
              googleRequests: gamCalls.length,
              messageReads: 0,
              syntheticOnly: true,
            }),
        );
      } finally {
        if (registry) await disposePluginRegistryInstances(registry);
        clearPluginHostRuntimeState();
        clearPluginMetadataLifecycleCaches();
        resetPluginRuntimeStateForTest();
      }
    },
  );
});
