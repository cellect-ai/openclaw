import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import {
  isSlackOrigin,
  type SlackAdminOrigin,
  type SlackReviewerPublication,
} from "./admin-action-origin.js";
import {
  escapeSlack,
  fetchSlackReviewers,
  postSlackText,
  requireSlackReviewers,
  sendSlackDm,
  sendSlackReviewerCard,
  slackReviewerMessage,
  slackStateLabel,
  updateSlackMessage,
  type SlackCardView,
} from "./admin-action-slack.js";
import { loadAdminAction, transitionAdminAction, type AdminActionRecord } from "./admin-action.js";
import { configFromRuntime, type ResolvedPluginConfig } from "./fi-delegation.js";

export const SLACK_PENDING_NOTE =
  "Sent privately to the organization's administrators in Slack and waiting for the first decision. You will be told here when one decides. Approval and verified execution are separate outcomes.";

type View = (record: AdminActionRecord) => SlackCardView;
const isOpen = (view: View, record: AdminActionRecord) =>
  ["pending", "held"].includes(view(record).status) && !record.execution;

/** What the agent is told: the request's actual state, which a fast reviewer may already have changed. */
export function slackToolResult(record: AdminActionRecord) {
  return ["pending", "held"].includes(record.status) && !record.execution
    ? {
        requestId: record.id,
        status: "pending_approval",
        cardPosted: true,
        tellRequester: SLACK_PENDING_NOTE,
      }
    : {
        requestId: record.id,
        status: record.status === "denied" ? "declined" : record.status,
        cardPosted: true,
        tellRequester:
          "An administrator decided this request while it was being sent. The outcome is posted in this conversation. Approval and verified execution are separate outcomes.",
      };
}

/**
 * Every administrator's private copy shows the current state and keeps its
 * buttons only while a decision is open. A copy not yet sent is sent (an open
 * request only), so a retry reaches whoever missed it. With `announce`, the
 * requester also gets the outcome; a released wire link goes only to their own
 * DM with the bot, never to a channel thread or an administrator's copy.
 */
export async function publishSlackAdminAction(
  api: OpenClawPluginApi,
  record: AdminActionRecord,
  view: View,
  assertCurrent: () => void,
  announce: boolean,
): Promise<AdminActionRecord> {
  const origin = record.origin;
  if (!isSlackOrigin(origin)) {
    throw new Error("Missing approval origin.");
  }
  const message = (r: AdminActionRecord) =>
    slackReviewerMessage(view(r), origin.requesterSlackUserId);
  const add = (r: AdminActionRecord, entry: SlackReviewerPublication) => ({
    ...r,
    slackPublications: [...(r.slackPublications ?? []), entry],
  });
  let current = record;
  const known = new Set((record.slackPublications ?? []).map((entry) => entry.slackUserId));
  const justSent = new Set<string>();
  let failures = 0;
  if (isOpen(view, record)) {
    for (const reviewer of await fetchSlackReviewers(configFromRuntime(api), api.logger.warn)) {
      if (known.has(reviewer)) {
        continue;
      }
      try {
        const sent = await sendSlackReviewerCard(api, {
          accountId: origin.accountId,
          reviewerSlackUserId: reviewer,
          ...message(current),
          assertCurrent,
        });
        const entry: SlackReviewerPublication = { slackUserId: reviewer, ...sent };
        let next = add(current, entry);
        if (!(await transitionAdminAction(api, current, next, assertCurrent))) {
          // Someone changed the request while cards were going out: look again.
          const latest = await loadAdminAction(api, record.id);
          if (latest && isOpen(view, latest)) {
            next = add(latest, entry);
            if (!(await transitionAdminAction(api, latest, next, assertCurrent))) {
              throw new Error("Approval publication could not be recorded.");
            }
          } else {
            // Decided meanwhile: stop sending and bring this copy to the decided state.
            await updateSlackMessage(api, {
              accountId: origin.accountId,
              ...sent,
              ...message(latest ?? current),
            }).catch(() => undefined);
            current = latest ?? current;
            justSent.clear();
            break;
          }
        }
        current = next;
        known.add(reviewer);
        justSent.add(reviewer);
      } catch {
        failures += 1;
      }
    }
  }
  for (const entry of current.slackPublications ?? []) {
    if (!justSent.has(entry.slackUserId)) {
      try {
        assertCurrent();
        await updateSlackMessage(api, {
          accountId: origin.accountId,
          ...entry,
          ...message(current),
        });
      } catch {
        failures += 1;
      }
    }
  }
  if (failures) {
    api.logger.warn(`fi-user: ${failures} Slack approval card delivery or update(s) failed`);
  }
  if (!current.slackPublications?.length) {
    throw new Error("Approval publication has no native receipt; nothing can be approved.");
  }
  if (announce) {
    await announceOutcome(api, current, view(current), origin, assertCurrent);
  }
  return current;
}

async function announceOutcome(
  api: OpenClawPluginApi,
  record: AdminActionRecord,
  card: SlackCardView,
  origin: SlackAdminOrigin,
  assertCurrent: () => void,
) {
  const mention = `<@${origin.requesterSlackUserId}>`;
  const headline = `${mention} ${escapeSlack(card.title)}: ${slackStateLabel(card)}`;
  const post = async (text: string) => {
    assertCurrent();
    await postSlackText(api, {
      accountId: origin.accountId,
      channelId: origin.channelId,
      ...(origin.threadTs ? { threadTs: origin.threadTs } : {}),
      text,
    });
  };
  const wiring = record.execution?.wiringReceipt;
  if (!wiring) {
    await post(`${headline}\n${escapeSlack(card.summary)}`);
    return;
  }
  const details = `${headline}\n${escapeSlack(wiring.companyName)}\nRecipient: ${escapeSlack(wiring.recipientEmail)}\n${wiring.url}\nExpires: ${escapeSlack(wiring.expiresAt)}`;
  if (origin.channelId.startsWith("D")) {
    await post(details);
    return;
  }
  await sendSlackDm(api, {
    accountId: origin.accountId,
    userId: origin.requesterSlackUserId,
    text: details,
    assertCurrent,
  });
  try {
    await post(`${headline}. I sent the details to ${mention} privately.`);
  } catch {
    api.logger.warn("fi-user: wire-link delivered privately; thread note could not be posted");
  }
}

/**
 * A Slack request nobody can approve (no typed operation): tell each reviewer,
 * with no buttons and no stored state, that an administrator has to do it.
 */
export async function sendSlackNotice(
  api: OpenClawPluginApi,
  config: ResolvedPluginConfig,
  origin: SlackAdminOrigin,
  notice: { label: string; description: string },
  assertCurrent: () => void,
) {
  const reviewers = await requireSlackReviewers(config, api.logger.warn);
  const text = [
    `<@${origin.requesterSlackUserId}> asked for: ${escapeSlack(notice.label)}`,
    escapeSlack(
      notice.description
        .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
        .trim()
        .slice(0, 500),
    ),
    "This needs an administrator to do it (for example with the Admin agent). Nothing has been executed and there is nothing to approve here.",
  ].join("\n");
  let notified = 0;
  for (const userId of reviewers) {
    try {
      await sendSlackDm(api, { accountId: origin.accountId, userId, text, assertCurrent });
      notified += 1;
    } catch {
      api.logger.warn("fi-user: an administrator notice could not be delivered");
    }
  }
  if (!notified) {
    throw new Error("The administrators could not be notified in Slack. Nothing was executed.");
  }
  return {
    status: "not_executable",
    cardPosted: false,
    administratorsNotified: notified,
    tellRequester:
      "The administrators were notified privately in Slack. Nothing was executed and nothing is awaiting approval; an administrator has to do this themselves (for example with the Admin agent).",
  };
}
