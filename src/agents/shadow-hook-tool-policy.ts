// Fi shadow-turn tool cap (Cellect fork).
//
// A `hook:fi-shadow:` run reads untrusted inbound mail with a member's private
// data in reach, so the gateway itself, not a plugin's good manners, bounds its
// tool surface to the Fi read API and the draft-only mailbox tool. Every run
// entry (embedded runner, capability profile) applies the same cap; a narrower
// request is honoured, a wider one (including `*` or a group) is cut down.

import {
  isAgentWatchHookSessionKey,
  isShadowHookSessionKey,
  isAttestedBackgroundHookSessionKey,
  isGuestHookSessionKey,
  isPersonalReviewHookSessionKey,
} from "../infra/hook-requester-attestation.js";
import { toolGrantNames, type ToolGrant } from "../shared/tool-grant.js";
import { normalizeToolPolicyName } from "./tool-policy.js";

// Each renamed fi-user tool keeps its old name as an alias for one release (A2);
// the second name of each pair is the alias, removed with it (A2-R).
export const SHADOW_HOOK_TOOL_ALLOWLIST: readonly string[] = [
  "fi_api",
  "fi_user_api",
  "m365_shadow_mail",
];
export const REVIEW_HOOK_TOOL_ALLOWLIST: readonly string[] = [
  "desk_work_items",
  "fi_user_work_items",
  "desk_agent_profile",
  "fi_user_agent_profile",
  "desk_review_sources",
  "fi_user_review_sources",
  "desk_review_report",
  "fi_user_review_report",
  "m365_review_read",
];
const ADMIN_REVIEW_HOOK_TOOL_ALLOWLIST: readonly string[] = [
  ...REVIEW_HOOK_TOOL_ALLOWLIST,
  "cellect_operation",
  "fi_admin_operation",
  "sheets",
  "fi_workbook",
];

/** A watch wake reads and records its one watch through Fi's operation tool, on the watch's own token. */
export const WATCH_HOOK_TOOL_ALLOWLIST: readonly string[] = ["cellect_operation"];

/** A guest turn reaches the outside person's own data through one requester-bound API tool. */
export const GUEST_HOOK_TOOL_ALLOWLIST: readonly string[] = ["access_api", "guest_api"];

export const SHADOW_CLI_REFUSAL =
  "hook:fi-shadow: sessions cannot run on a CLI backend (its native tools sit outside the shadow tool cap)";

/** True when any of the run's session keys names a Fi shadow hook. */
export function isShadowHookRun(...sessionKeys: Array<string | undefined | null>): boolean {
  return sessionKeys.some((key) => isShadowHookSessionKey(key));
}

export function isRestrictedBackgroundHookRun(...keys: Array<string | undefined | null>): boolean {
  return keys.some(isAttestedBackgroundHookSessionKey);
}
export function capBackgroundHookToolsAllow(
  keys: Array<string | undefined | null>,
  requested?: readonly string[],
): string[] {
  const hookKeys = keys.filter(isAttestedBackgroundHookSessionKey);
  const reviewKeys = hookKeys.filter(isPersonalReviewHookSessionKey);
  const adminReview =
    reviewKeys.some((key) => key?.toLowerCase().startsWith("agent:cellect-fi-admin:")) &&
    !reviewKeys.some((key) => key?.toLowerCase().startsWith("agent:cellect-fi-user:"));
  const purposes = hookKeys.map((key) =>
    isPersonalReviewHookSessionKey(key)
      ? adminReview
        ? ADMIN_REVIEW_HOOK_TOOL_ALLOWLIST
        : REVIEW_HOOK_TOOL_ALLOWLIST
      : isAgentWatchHookSessionKey(key)
        ? WATCH_HOOK_TOOL_ALLOWLIST
        : isGuestHookSessionKey(key)
          ? GUEST_HOOK_TOOL_ALLOWLIST
          : capShadowHookToolsAllow(undefined, key),
  );
  const allow = (purposes[0] ?? SHADOW_HOOK_TOOL_ALLOWLIST).filter((tool) =>
    purposes.every((scope) => scope.includes(tool)),
  );
  if (requested === undefined) {
    return [...allow];
  }
  const names = new Set(requested.map(normalizeToolPolicyName));
  return allow.filter((tool) => names.has("*") || names.has(tool));
}

/** The allowlist a shadow run may carry: the requested one cut to the shadow tools. */
export function capShadowHookToolsAllow(
  requested?: readonly string[],
  sessionKey?: string | null,
): string[] {
  const allowed = /(?:^|:)hook:fi-co:/i.test(sessionKey ?? "")
    ? ["co_prepare_draft"]
    : /(?:^|:)hook:fi-rfi:/i.test(sessionKey ?? "")
      ? ["rfi_prepare_draft"]
      : SHADOW_HOOK_TOOL_ALLOWLIST;
  if (requested === undefined) {
    return [...allowed];
  }
  const names = new Set(requested.map(normalizeToolPolicyName));
  return allowed.filter((tool) => names.has("*") || names.has(tool));
}

/** Run-parameter overrides for a shadow run; empty for every other run. */
export function shadowHookRunParams(
  sessionKey: string | undefined | null,
  requested: {
    toolsAllow?: ToolGrant<readonly string[]>;
    toolExecutionAllow?: readonly string[];
  },
):
  | {
      toolsAllow: string[];
      toolExecutionAllow: string[];
      disableMessageTool: true;
      disableToolSearch: true;
      forceMessageTool: false;
      forceCodeModeTools: false;
      codeModeOverride: false;
    }
  | Record<string, never> {
  if (!isRestrictedBackgroundHookRun(sessionKey)) {
    return {};
  }
  const toolsAllow = capBackgroundHookToolsAllow(
    [sessionKey],
    toolGrantNames(requested.toolsAllow),
  );
  return {
    toolsAllow,
    toolExecutionAllow: capBackgroundHookToolsAllow(
      [sessionKey],
      requested.toolExecutionAllow,
    ).filter((tool) => toolsAllow.includes(tool)),
    disableMessageTool: true,
    // Tool Search controls are exempt from the execution gate; with two tools
    // there is nothing to discover, and a catalog must not widen the cap.
    disableToolSearch: true,
    forceMessageTool: false,
    forceCodeModeTools: false,
    codeModeOverride: false,
  };
}
