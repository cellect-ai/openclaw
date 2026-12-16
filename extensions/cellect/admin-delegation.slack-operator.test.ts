import { describe, expect, it } from "vitest";
import {
  fetchMock,
  installDelegationFixtures,
  minted,
  plugin,
  SLACK_CHANNEL,
  SLACK_THREAD,
  slackThread,
  TOKEN,
} from "./admin-delegation.test-helpers.js";

installDelegationFixtures();

describe("audited Slack requester authority", () => {
  it.each([
    { authorized: true, accepted: true },
    { authorized: false, accepted: false },
    { authorized: true, accountOverride: "other", accepted: false },
    { authorized: true, resolvedEmail: "other@example.com", accepted: false },
  ])("binds an audited Slack event to the exact requester and native route (%j)", async (test) => {
    const turn = plugin();
    const message = slackThread();
    const grantId = "93f9111f-4e66-4884-b64b-61ad88c64589";
    const eventId = `operator:${grantId}`;
    const accountId = "fi-admin";
    const issuedAt = Date.now();
    const source = {
      grantId,
      agentId: "cellect-fi-admin",
      actorEmail: "operator@example.com",
      requesterEmail: "admin@example.com",
      accountId,
      workspaceId: "T012345678",
      channelId: SLACK_CHANNEL,
      threadTs: "1792189039.487369",
      sourceTs: message.arrive.messageId,
      requesterSlackUserId: message.arrive.senderId,
    };
    if (test.authorized) {
      const capability = turn.runtimeContext("slack", "fi-operator-turn-authorization") as {
        authorizeDispatch: (admission: unknown, sessionKey: string) => Promise<boolean>;
      };
      const tenant = { orgId: "org-a", environment: "prod" };
      fetchMock.mockResolvedValueOnce(Response.json({ allowed: true, ...source, ...tenant }));
      await expect(
        capability.authorizeDispatch(
          {
            ...source,
            issuedAt,
            expiresAt: issuedAt + 300_000,
            message: "Review the quoted source",
            authority: {
              version: 1,
              ...tenant,
              signature: "a".repeat(64),
              messageSha256: "b".repeat(64),
            },
          },
          SLACK_THREAD,
        ),
      ).resolves.toBe(true);
    }
    const channelContext = {
      ...message.start.channelContext,
      chat: { id: SLACK_CHANNEL, eventId },
    };
    const dispatchAccount = test.accountOverride ?? accountId;
    await turn.arrive({
      ...message.arrive,
      messageId: eventId,
      accountId: dispatchAccount,
      channelContext,
    });
    await turn.start({ ...message.start, accountId: dispatchAccount, channelContext });
    const mint = (await minted().json()) as Record<string, unknown>;
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ...mint,
        requester: { channel: "slack", email: test.resolvedEmail ?? source.requesterEmail },
      }),
    );
    const result = await turn.exec(message.exec);
    expect(result?.params?.env?.FI_DELEGATED_USER_TOKEN).toBe(test.accepted ? TOKEN : undefined);
    if (test.resolvedEmail) {
      expect(result?.block).toBe(true);
    }
  });
});
