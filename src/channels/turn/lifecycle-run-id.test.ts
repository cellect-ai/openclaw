// Preserve mock setup before modules that consume it.
// oxfmt-ignore
import { channelTurnMocks } from "./run-channel-turn.test-support.js";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { DispatchReplyWithBufferedBlockDispatcher } from "../../auto-reply/reply/provider-dispatcher.types.js";
import { dispatchInboundReplyWithBase } from "../../plugin-sdk/inbound-reply-dispatch.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { dispatchAssembledChannelTurn } from "./lifecycle.js";
import {
  createCtx,
  createDurableSendResult,
  createRecordInboundSession,
} from "./run-channel-turn.delivery.test-helpers.js";
import {
  assembledTurn,
  finalDispatch,
  finalInfo,
  resetTurnState,
} from "./turn-state.test-support.js";

const { resolveOutboundDurableFinalDeliverySupport, sendDurableMessageBatch } = channelTurnMocks;
const tempDirs = createSuiteTempRootTracker({ prefix: "openclaw-channel-turn-run-id-" });
let storePath: string;

describe("channel turn durable delivery runId propagation", () => {
  beforeAll(async () => {
    await tempDirs.setup();
  });

  afterAll(async () => {
    await tempDirs.cleanup();
  });

  beforeEach(async () => {
    resetTurnState();
    storePath = path.join(await tempDirs.make("turn-"), "sessions.json");
    resolveOutboundDurableFinalDeliverySupport.mockResolvedValue({ ok: true });
    sendDurableMessageBatch.mockResolvedValue(createDurableSendResult(["m-1"]));
  });

  it("propagates agentRun.runId to durable final delivery without executionIdentityToken", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onAgentRunStart?.("run-no-exec-token");
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "shapeadminprod",
        routeSessionKey: "agent:cellect-fi-admin:matrix:channel:!room:matrix.cellect.ai",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:matrix.cellect.ai",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      channel: "matrix",
      accountId: "shapeadminprod",
      runId: "run-no-exec-token",
    });
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]?.executionIdentityToken).toBeUndefined();
  });

  it("falls back to replyOptions.runId when durable delivery runs before onAgentRunStart", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      await params.dispatcherOptions.deliver({ text: "early reply" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "slack",
        accountId: "fi-admin",
        routeSessionKey: "agent:cellect-fi-admin:slack:direct:u1",
        ctxPayload: createCtx({
          Surface: "slack",
          Provider: "slack",
          OriginatingTo: "user:u1",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        replyOptions: { runId: "pre-seeded-run-id" },
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "pre-seeded-run-id",
    });
  });

  it("preserves both runId and executionIdentityToken when both are emitted", async () => {
    const token = createExecutionIdentityAdmissionToken("run-with-token");
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-with-token",
        executionIdentityToken: token,
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "shapeadminprod",
        routeSessionKey: "agent:cellect-fi-admin:matrix:channel:!room:matrix.cellect.ai",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:matrix.cellect.ai",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-with-token",
      executionIdentityToken: token,
    });
  });

  it("propagates agentRun.runId through dispatchInboundReplyWithBase durable delivery", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onAgentRunStart?.("run-from-base");
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchInboundReplyWithBase({
      cfg: {},
      channel: "matrix",
      accountId: "shapeadminprod",
      route: { agentId: "main", sessionKey: "agent:main:matrix:peer" },
      storePath,
      ctxPayload: createCtx({
        Surface: "matrix",
        Provider: "matrix",
        OriginatingTo: "room:!room:matrix.cellect.ai",
      }),
      core: {
        channel: {
          session: { recordInboundSession: createRecordInboundSession() },
          reply: { dispatchReplyWithBufferedBlockDispatcher: dispatch },
        },
      },
      deliver: vi.fn(),
      durable: { replyToMode: "all" },
      onRecordError: vi.fn(),
      onDispatchError: vi.fn(),
    });

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-from-base",
    });
  });
});
