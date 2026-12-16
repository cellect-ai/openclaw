import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import { projectSlackChannelThread } from "./channel-projection-publisher.js";
import { isSlackChannelThreadSessionKey } from "./channel-projection-session.js";
import { registerSlackProjectionReconciler } from "./channel-projection.js";
import { isSlackDirectSessionKey, recoverSlackDirectProjection } from "./direct-projection.js";
import { projectionFailureKind } from "./projection-failure.js";

const MATRIX_ROOM_ID = /![^:\s]+:[^\s]+/;
const SLACK_FILE_ID = /^F[A-Z0-9]+$/i;
const SLACK_ASYNC_MATERIALIZE_DELAYS_MS = [2_500, 5_000, 10_000] as const;
const SLACK_FILE_WAKE_FOLLOWUP_DELAY_MS = 3_000;

function scheduleUnrefTimer(fn: () => void, delayMs: number): void {
  const timer = setTimeout(fn, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

export type SlackProjectionMessage = {
  content: string;
  sessionKey?: string;
  messageId?: string;
  runId?: string;
  senderId?: string;
};

export type SlackProjectionContext = {
  channelId: string;
  sessionKey?: string;
  messageId?: string;
  runId?: string;
  senderId?: string;
  accountId?: string;
};

export function registerSlackChannelProjection(
  api: OpenClawPluginApi,
  connection: () => { baseUrl: string; token?: string; fullRefreshesPerTick?: number },
) {
  const reconciler = registerSlackProjectionReconciler(api, connection);
  api.registerGatewayMethod(
    "fi.slackProjection.sync",
    async ({ params, respond }) => {
      const { baseUrl, token } = connection();
      let channelProjectionAttempted = false;
      try {
        if (token && typeof params?.sessionKey === "string" && params.directSource) {
          respond(
            true,
            await recoverSlackDirectProjection(
              api,
              { baseUrl, token },
              params.sessionKey,
              params.directSource,
            ),
          );
          return;
        }
        if (
          !token ||
          typeof params?.sessionKey !== "string" ||
          typeof params.accountId !== "string" ||
          typeof params.requesterSenderId !== "string"
        ) {
          throw new Error("Missing Slack projection parameters");
        }
        channelProjectionAttempted = true;
        const projected = await projectSlackChannelThread({
          api,
          token,
          baseUrl,
          sessionKey: params.sessionKey,
          accountId: params.accountId,
          requesterSenderId: params.requesterSenderId,
        });
        if (!projected) {
          throw new Error("Unsupported Slack channel session");
        }
        respond(true, { projected: true });
      } catch (error) {
        // The caller still receives the immediate failure, but a transient
        // snapshot failure must enter the bounded live retry path instead of
        // waiting for the periodic reconciliation sweep. The reconciler only
        // admits supported Slack channel-thread session keys.
        if (
          channelProjectionAttempted &&
          typeof params?.sessionKey === "string" &&
          isSlackChannelThreadSessionKey(params.sessionKey)
        ) {
          reconciler.retryChannelProjection(params.sessionKey);
        }
        const message = error instanceof Error ? error.message : "Slack projection failed";
        respond(false, { error: message }, errorShape(ErrorCodes.UNAVAILABLE, message));
      }
    },
    { scope: "operator.admin" },
  );
  api.on("message_received", (event, context) => {
    if (context.channelId !== "slack") {
      return;
    }
    const sessionKey = event.sessionKey ?? context.sessionKey;
    if (sessionKey && isSlackDirectSessionKey(sessionKey)) {
      reconciler.wake(sessionKey, "direct");
    }
  });
  api.on("message_sent", async (event, context) => {
    if (!event.success || context.channelId !== "slack" || !context.accountId) {
      return;
    }
    const sessionKey = event.sessionKey ?? context.sessionKey;
    const accountId = context.accountId;
    const messageId =
      typeof event.messageId === "string" && event.messageId.trim()
        ? event.messageId.trim()
        : typeof context.messageId === "string" && context.messageId.trim()
          ? context.messageId.trim()
          : undefined;
    reconciler.noteActivity(sessionKey);
    const { baseUrl, token } = connection();
    if (!sessionKey || !token) {
      return;
    }
    if (/^agent:[^:]+:slack:(channel|group):[cg][a-z0-9]+$/i.test(sessionKey)) {
      reconciler.wake(sessionKey);
      if (messageId && SLACK_FILE_ID.test(messageId)) {
        scheduleUnrefTimer(() => reconciler.wake(sessionKey), SLACK_FILE_WAKE_FOLLOWUP_DELAY_MS);
      }
      return;
    }
    if (isSlackDirectSessionKey(sessionKey)) {
      reconciler.wake(sessionKey, "direct");
      if (messageId && SLACK_FILE_ID.test(messageId)) {
        scheduleUnrefTimer(
          () => reconciler.wake(sessionKey, "direct"),
          SLACK_FILE_WAKE_FOLLOWUP_DELAY_MS,
        );
      }
      return;
    }
    // Slack's `files.completeUploadExternal` returns a file id (`F...`) before
    // the resulting `file_share` message is materialized in `conversations.replies`.
    // Re-read on a short bounded backoff if the delivered message/file is not yet
    // visible in the immediate snapshot instead of declaring convergence early.
    const projectAfterDelivery = (attempt: number) => {
      const current = connection();
      if (!current.token) {
        return;
      }
      let observed: boolean | undefined;
      void projectSlackChannelThread({
        api,
        token: current.token,
        baseUrl: current.baseUrl,
        sessionKey,
        accountId,
        discover: true,
        ...(messageId
          ? {
              expectedMessageId: messageId,
              onExpectedMessageObserved: (seen) => {
                observed = seen;
              },
            }
          : {}),
      })
        .then((projected) => {
          if (!projected) {
            return;
          }
          if (!messageId || observed !== false) {
            reconciler.channelProjectionSucceeded(sessionKey);
            return;
          }
          const delayMs = SLACK_ASYNC_MATERIALIZE_DELAYS_MS[attempt];
          if (delayMs !== undefined) {
            scheduleUnrefTimer(() => projectAfterDelivery(attempt + 1), delayMs);
            return;
          }
          reconciler.retryChannelProjection(sessionKey);
        })
        .catch((error: unknown) => {
          api.logger.warn(
            `fi-user: channel projection failed after Slack delivery kind=${projectionFailureKind(error)} session=${sessionKey}`,
          );
          reconciler.retryChannelProjection(sessionKey);
        });
    };
    projectAfterDelivery(0);
  });
  return {
    /** A failed immediate snapshot is live work, not periodic ACL maintenance. */
    retryChannelProjection: reconciler.retryChannelProjection,
    channelProjectionSucceeded: reconciler.channelProjectionSucceeded,
    /** Inbound Slack or Matrix activity: plan its projection rooms ahead of the rotation. */
    noteInboundActivity: (context: {
      channelId: string;
      sessionKey?: string;
      conversationId?: string;
    }) => {
      reconciler.noteActivity(context.sessionKey);
      if (context.channelId === "matrix") {
        reconciler.noteActivity(MATRIX_ROOM_ID.exec(context.conversationId ?? "")?.[0]);
      }
    },
  };
}
