// Cross-repository proof fixture: stage next to fi-user/index.ts with the exact
// committed infra plugin in ./requester-fixture. No implementation is mocked.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, expect, it, vi } from "vitest";
import { resolveOpenClawPluginToolInputs } from "../../src/agents/openclaw-tools.plugin-context.js";
import { PluginInstance } from "../../src/plugins/plugin-instance.js";
import { createChannelRuntimeContextRegistry } from "../../src/plugins/runtime/channel-runtime-contexts.js";
import fiUser from "./index.js";
import { sealCache } from "./requester-fixture/cellect-mail.js";
import requester from "./requester-fixture/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("composes both registered plugins through managed runtime contexts and actual host factory context", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "voice-composed-"));
  const owner = new PluginInstance("fi-user"),
    consumer = new PluginInstance("cellect-requester-google");
  const contexts = createChannelRuntimeContextRegistry();
  const hooks = new Map(),
    subscriptions = [],
    cleanups = [],
    graph = [],
    proofs = [];
  let proofBarrier, proofEntered;
  const email = "speaker@example.com",
    agentId = "cellect-fi-admin";
  const gam = path.join(dir, "gam"),
    cache = path.join(dir, "cache.json");
  try {
    await fs.writeFile(gam, '#!/bin/sh\nprintf "id,name\\nfixture,synthetic\\n"\n', {
      mode: 0o700,
    });
    await fs.writeFile(
      cache,
      sealCache(
        {
          AccessToken: {
            one: {
              client_id: "client",
              target: "Mail.Read",
              expires_on: "9999999999",
              secret: "synthetic-access",
            },
          },
          RefreshToken: { one: { client_id: "client", secret: "synthetic-refresh" } },
        },
        null,
        0,
      ),
    );
    vi.stubEnv("VOICE_BROKER", "synthetic");
    vi.stubEnv("FI_THREADS_ENV_BY_ACCOUNT", JSON.stringify({ admin: "prod" }));
    const config = {
      plugins: {
        entries: {
          "fi-user": {
            config: {
              baseUrl: "https://fi.test/fi",
              brokerTokenEnv: "VOICE_BROKER",
              matrixTenantOrgId: "tenant",
            },
          },
          "cellect-requester-google": {
            config: {
              agents: [agentId],
              gamBinary: gam,
              gamConfigDir: dir,
              auditLog: path.join(dir, "google-audit"),
              ownedAccountProfiles: {
                [email]: {
                  approval: { method: "operator-approved" },
                  googleAccounts: [email],
                  aliases: [],
                },
              },
              m365Mail: {
                agents: [agentId],
                auditLog: path.join(dir, "m365-audit"),
                connections: {
                  [email]: { clientId: "client", tenantId: "tenant", tokenCachePath: cache },
                },
              },
            },
          },
        },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        if (url === "https://fi.test/fi/api/threads/agent-authorize") {
          const input = JSON.parse(init.body);
          proofs.push(input);
          if (input.googleRequester && proofBarrier) {
            proofEntered();
            await proofBarrier;
          }
          return new Response(
            JSON.stringify({
              ok: true,
              agentId,
              orgId: "tenant",
              ...(input.googleRequester
                ? {
                    googleRequester: {
                      matrixUserId: input.speakerMxid ?? "@speaker:matrix.test",
                      email:
                        input.speakerMxid === "@other:matrix.test" ? "other@example.com" : email,
                      policy: "own-accounts",
                      tier: "admin",
                    },
                  }
                : {}),
            }),
          );
        }
        graph.push(url);
        return new Response(
          JSON.stringify({
            mail: email,
            userPrincipalName: email,
            proxyAddresses: ["SMTP:" + email, "smtp:alias@example.com"],
          }),
        );
      }),
    );
    owner.run(() =>
      fiUser.register(
        createTestPluginApi({
          id: "fi-user",
          name: "Fi User Delegation",
          config,
          runtime: { channel: { runtimeContexts: contexts } },
          on: (name, handler) => {
            if (name === "before_agent_reply")
              hooks.set(name, [...(hooks.get(name) ?? []), owner.wrap(handler)]);
          },
          registerAgentEventSubscription: (x) => subscriptions.push(owner.wrap(x)),
          registerRuntimeLifecycle: (x) => cleanups.push(owner.wrap(x)),
        }),
      ),
    );
    let factory;
    consumer.run(() =>
      requester.register({
        config,
        runtime: { channel: { runtimeContexts: contexts } },
        registerTool: (f) => {
          factory = consumer.wrap(f);
        },
      }),
    );
    const admission = {
      runId: "host-run",
      agentId,
      accountId: "admin",
      channel: "matrix",
      senderId: "@speaker:matrix.test",
      chatId: "!room:matrix.test:thread:$root",
      sessionKey: `agent:${agentId}:matrix:channel:!room:matrix.test:thread:$root`,
      channelContext: {
        sender: { id: "@speaker:matrix.test" },
        chat: { id: "!room:matrix.test", talkThreadRootEventId: "$root" },
      },
    };
    for (const hook of hooks.get("before_agent_reply")) await hook({}, admission);
    const { context } = resolveOpenClawPluginToolInputs({
      options: {
        config,
        runId: admission.runId,
        agentSessionKey: admission.sessionKey,
        agentChannel: "matrix",
        agentAccountId: "admin",
        nativeChannelId: "!room:matrix.test",
        requesterSenderId: admission.senderId,
      },
    });
    let tools = factory(context);
    expect(tools.map((x) => x.name)).toEqual(["requester_gmail", "requester_gdrive", "m365_mail"]);
    for (const tool of tools) {
      const input =
        tool.name === "m365_mail"
          ? { action: "account" }
          : { action: "search", query: "synthetic" };
      const result = await tool.execute("synthetic", input);
      expect(result).toBeDefined();
      if (tool.name === "m365_mail") expect(result.details.aliases).toEqual(["alias@example.com"]);
    }
    expect(
      proofs
        .filter((x) => x.googleRequester)
        .every(
          (x) =>
            x.mode === "voice" &&
            x.speakerMxid === admission.senderId &&
            x.threadRootEventId === "$root" &&
            !("eventId" in x),
        ),
    ).toBe(true);
    expect(graph.every((url) => url.includes("/me?") && !url.includes("/messages"))).toBe(true);
    // Another speaker/run on the same thread cannot borrow the first mailbox.
    const otherAdmission = {
      ...admission,
      runId: "other-run",
      senderId: "@other:matrix.test",
      channelContext: { ...admission.channelContext, sender: { id: "@other:matrix.test" } },
    };
    for (const hook of hooks.get("before_agent_reply")) await hook({}, otherAdmission);
    const otherTools = factory({
      ...context,
      runId: "other-run",
      requesterSenderId: otherAdmission.senderId,
    });
    await expect(otherTools[2].execute("other", { action: "account" })).rejects.toThrow(
      "not connected",
    );
    await tools[2].execute("original", { action: "account" });
    for (const race of ["replacement", "abort"]) {
      let release, entered;
      proofBarrier = new Promise((resolve) => {
        release = resolve;
      });
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      proofEntered = entered;
      const beforeRace = graph.length,
        abort = new AbortController();
      const pending = tools[2].execute(race, { action: "account" }, abort.signal);
      await started;
      if (race === "replacement")
        for (const hook of hooks.get("before_agent_reply")) await hook({}, admission);
      else abort.abort();
      release();
      proofBarrier = undefined;
      await expect(pending).rejects.toThrow();
      expect(graph.length).toBe(beforeRace);
      tools = factory(context);
    }
    for (const sub of subscriptions)
      await sub.handle(
        { runId: "host-run", stream: "lifecycle", data: { phase: "end", executionSettled: false } },
        {},
      );
    await tools[2].execute("fallback", { action: "account" });
    for (const sub of subscriptions)
      await sub.handle(
        { runId: "host-run", stream: "lifecycle", data: { phase: "end", executionSettled: true } },
        {},
      );
    const before = graph.length;
    await expect(tools[2].execute("retired", { action: "account" })).rejects.toThrow();
    expect(graph.length).toBe(before);
    const textAdmission = {
      ...admission,
      runId: "text-run",
      channelContext: {
        sender: { id: admission.senderId },
        chat: { id: "!room:matrix.test", eventId: "$text" },
      },
    };
    for (const hook of hooks.get("before_agent_reply")) await hook({}, textAdmission);
    const textTools = factory({ ...context, runId: "text-run", currentMessageId: "$text" });
    for (const tool of textTools)
      await tool.execute(
        "text",
        tool.name === "m365_mail"
          ? { action: "account" }
          : { action: "search", query: "synthetic" },
      );
    expect(
      proofs.some(
        (input) =>
          input.eventId === "$text" &&
          input.googleRequester === "own-accounts" &&
          !("mode" in input),
      ),
    ).toBe(true);
  } finally {
    for (const cleanup of cleanups) await cleanup.dispose?.();
    await consumer.dispose();
    await owner.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
