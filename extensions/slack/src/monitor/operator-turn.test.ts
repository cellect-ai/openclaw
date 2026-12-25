import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";
import type { SlackIngressTurnLifecycle } from "./ingress.types.js";
import type { SlackMessageHandler } from "./message-handler.js";
import { createSlackOperatorTurnRuntime, type SlackOperatorIngress } from "./operator-turn.js";

function fixture() {
  const issuedAt = Date.now();
  const turn: SlackOperatorIngress = {
    accountId: "fi-admin",
    workspaceId: "T012345678",
    channelId: "C012345678",
    threadTs: "1700000000.000001",
    sourceTs: "1700000000.000002",
    requesterSlackUserId: "U012345678",
    grantId: "93f9111f-4e66-4884-b64b-61ad88c64589",
    actorEmail: "operator@example.test",
    requesterEmail: "requester@example.test",
    agentId: "fi-admin",
    issuedAt,
    expiresAt: issuedAt + 60_000,
    message: "Answer the source question.",
    authority: {
      version: 1,
      orgId: "test-org",
      environment: "dev",
      signature: "a".repeat(64),
      messageSha256: "b".repeat(64),
    },
  };
  const botId = "U876543210";
  const conversations = {
    members: vi.fn(async () => ({ ok: true, members: [turn.requesterSlackUserId, botId] })),
    info: vi.fn(async () => ({ ok: true, channel: { id: turn.channelId, is_private: true } })),
    replies: vi.fn().mockResolvedValue({
      ok: true,
      messages: [
        { ts: turn.threadTs, user: turn.requesterSlackUserId, text: "Question" },
        {
          ts: turn.sourceTs,
          thread_ts: turn.threadTs,
          user: botId,
          text: "Warning",
          metadata: { event_type: "cellect_bound_source_reply" },
        },
      ],
    }),
  };
  const users = {
    info: vi.fn(async () => ({ ok: true, user: { id: turn.requesterSlackUserId, is_bot: false } })),
  };
  const readClient = {
    auth: { test: vi.fn(async () => ({ ok: true, team_id: turn.workspaceId })) },
    conversations,
    users,
  } as unknown as WebClient;
  const sessionKey = `agent:${turn.agentId}:slack:group:${turn.channelId.toLowerCase()}:thread:${turn.threadTs}`;
  const admitted = vi.fn();
  const handleSlackMessage = vi.fn<SlackMessageHandler>(async (_message, opts) => {
    await opts.operatorTurn?.authorize(sessionKey);
    admitted();
    return false;
  });
  const authorize = vi.fn(async (_intent: SlackOperatorIngress, _sessionKey: string) => true);
  const lifecycle = {
    admission: "exclusive",
    abortSignal: new AbortController().signal,
  } as unknown as SlackIngressTurnLifecycle;
  const runtime = createSlackOperatorTurnRuntime({
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    botUserId: botId,
    readClient,
    handleSlackMessage,
    authorize,
    enqueue: vi.fn(async () => {}),
    assertAgentBinding: vi.fn(async () => {}),
  });
  return {
    runtime,
    turn,
    conversations,
    users,
    authorize,
    lifecycle,
    handleSlackMessage,
    sessionKey,
    admitted,
  };
}

describe("native Slack operator source", () => {
  it("verifies the physical parent and accepts a native reply hidden from Fi projection", async () => {
    const { runtime, turn, conversations } = fixture();
    await expect(runtime.preflight(turn)).resolves.toEqual(turn);

    conversations.replies.mockResolvedValueOnce({
      ok: true,
      messages: [{ ts: turn.sourceTs, thread_ts: turn.threadTs }],
    });
    await expect(runtime.preflight({ ...turn, threadTs: turn.sourceTs })).rejects.toThrow(
      "source message is not in the specified thread",
    );
  });

  it("requires a human requester and current Fi authority before dispatch", async () => {
    const { runtime, turn, users, lifecycle, authorize, admitted } = fixture();
    users.info.mockResolvedValueOnce({
      ok: true,
      user: { id: turn.requesterSlackUserId, is_bot: true },
    });
    await expect(runtime.preflight(turn)).rejects.toThrow(
      "requester is not an active Slack member",
    );

    authorize.mockResolvedValueOnce(false);
    await expect(runtime.dispatch(turn, lifecycle)).rejects.toThrow(
      "Fi operator turn authorization is no longer valid",
    );
    expect(admitted).not.toHaveBeenCalled();
  });

  it("dispatches one verified requester through the installed workspace's native route", async () => {
    const { runtime, turn, lifecycle, authorize, handleSlackMessage, sessionKey, admitted } =
      fixture();
    await runtime.dispatch(turn, lifecycle);

    expect(authorize).toHaveBeenCalledWith(turn, sessionKey);
    expect(handleSlackMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel: turn.channelId,
        team: turn.workspaceId,
        user: turn.requesterSlackUserId,
        ts: `operator:${turn.grantId}`,
        thread_ts: turn.threadTs,
        text: expect.stringContaining(turn.message),
      }),
      expect.objectContaining({
        senderAuthentication: "verified",
        operatorTurn: expect.objectContaining({
          agentId: turn.agentId,
          sourceTs: turn.sourceTs,
          threadTs: turn.threadTs,
        }),
        turnAdoptionLifecycle: lifecycle,
      }),
    );
    expect(handleSlackMessage.mock.calls[0]?.[1]).not.toHaveProperty("eventScope");
    expect(admitted).toHaveBeenCalledOnce();
  });
});
