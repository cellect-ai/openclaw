/**
 * Read-only helpers for turns no person started.
 *
 * A wake turn is one the Gateway started for a hook: the isolated run of a
 * hook-mapped job (a `:hook:` session) or the session event a hook leaves in
 * the agent's own session. It has no human requester and no operator. Such a
 * turn may open hidden sub-agents, but only read-only ones: the child runs
 * under the `read-only` permission mode and may call only the read tools
 * below. It is attributed through the turn's own requester origin, which names
 * the wake's session and no person; selecting a participant is refused.
 *
 * A Fi mail wake under source custody opens no helper at all (see
 * `mail-wake-tool-policy.ts`): a completion could outlive the custody run.
 *
 * Every other turn (a person's message, an operator run, a scheduled job, a
 * sub-agent orchestrating its own children) keeps its existing spawn policy.
 */
import { isHostSystemTurn } from "./agent-tools.turn-authority.js";
import { resolveRequesterPrincipalKey, type RequesterOrigin } from "./requester-origin.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.types.js";

/**
 * Tools a wake sub-agent may call. Each reads only local state: files, memory,
 * session history, images and skill text. No exec, write, send, web,
 * scheduling, session control or plugin tool is listed, so none is offered.
 */
export const WAKE_SUBAGENT_READ_TOOLS: readonly string[] = Object.freeze([
  "read",
  "ls",
  "find",
  "grep",
  "glob",
  "search",
  "memory_search",
  "memory_get",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "view_image",
  "pdf",
  "get_goal",
  "skills_search",
  "skills_read",
  "tool_search",
  "tool_describe",
]);

type WakeTurnCaller = {
  sessionKey: string;
  requesterOrigin?: RequesterOrigin;
  operatorAuthority?: unknown;
};

export type WakeTurnOwner = Readonly<{
  /** The wake's own session: the identity its children are attributed to. */
  ownerSessionKey: string;
}>;

/** `agent:<id>:hook:...` (or a bare `hook:...` logical key). */
export function isHookSessionKey(sessionKey: string | undefined): boolean {
  return typeof sessionKey === "string" && /(^|:)hook:/i.test(sessionKey.trim());
}

function isSubagentSessionKey(sessionKey: string | undefined): boolean {
  return typeof sessionKey === "string" && /(^|:)subagent:/i.test(sessionKey.trim());
}

/**
 * Names the wake that owns this turn, or undefined for every turn that is not
 * a wake. A turn with a human requester or an operator is never a wake.
 */
export function resolveWakeTurnOwner(params: {
  caller: WakeTurnCaller | undefined;
  agentSessionKey?: string;
  trigger?: string;
  inputProvenance?: { kind?: string; sourceTool?: string };
}): WakeTurnOwner | undefined {
  const { caller } = params;
  if (caller?.operatorAuthority) {
    return undefined;
  }
  if (resolveRequesterPrincipalKey({ requesterOrigin: caller?.requesterOrigin }) !== undefined) {
    return undefined;
  }
  // A missing caller on a hook key or hook event still counts: fail toward read-only.
  const sessionKey = params.agentSessionKey?.trim() || caller?.sessionKey || "";
  // A sub-agent's own children follow the sub-agent policy it was given.
  if (isSubagentSessionKey(sessionKey)) {
    return undefined;
  }
  // Either key naming a hook session makes this a wake: fail toward read-only.
  const hookRun = isHookSessionKey(sessionKey) || isHookSessionKey(caller?.sessionKey);
  const hookEvent =
    isHostSystemTurn({ trigger: params.trigger, inputProvenance: params.inputProvenance }) &&
    params.inputProvenance?.sourceTool === "hook";
  if (!hookRun && !hookEvent) {
    return undefined;
  }
  return Object.freeze({
    ownerSessionKey: caller?.requesterOrigin?.sessionKey || sessionKey || "wake",
  });
}

export type WakeSubagentSpawnRequest = {
  runtime: "subagent" | "acp";
  mode?: "run" | "session";
  visible: boolean;
  thread: boolean;
  worktree: boolean;
  requesterAgentId: string;
  targetAgentId?: string;
  /** A model override can select a runtime with its own native tools. */
  model?: string;
  cwd?: string;
  /** The read-only root the helper will run under. */
  root?: string;
  /** The call selected a participant (personal tool user) with its own authority. */
  participantSelected?: boolean;
};

/** The reason a wake may not open this child, or undefined when it may. */
export function resolveWakeSubagentSpawnRefusal(
  request: WakeSubagentSpawnRequest,
): string | undefined {
  const notAvailable =
    request.runtime !== "subagent"
      ? 'runtime="acp"'
      : request.visible
        ? "visible=true"
        : request.thread
          ? "thread=true"
          : request.mode === "session"
            ? 'mode="session"'
            : request.worktree
              ? "worktree=true"
              : request.targetAgentId && request.targetAgentId !== request.requesterAgentId
                ? "another agent"
                : request.model
                  ? "a model override"
                  : request.cwd && request.cwd !== request.root
                    ? "another working directory"
                    : request.participantSelected
                      ? "acting as another participant"
                      : undefined;
  return notAvailable
    ? `This turn was started by a wake, not by a person, so it can only open a hidden read-only helper of this agent; ${notAvailable} is not available. Spawn again without it, or do the work in this turn.`
    : undefined;
}

/** The child's tool allowlist: the read tools, narrowed further by any the parent carries. */
export function resolveWakeSubagentToolAllowlist(parentAllowlist?: readonly string[]): string[] {
  if (!parentAllowlist || parentAllowlist.length === 0) {
    return [...WAKE_SUBAGENT_READ_TOOLS];
  }
  const parent = new Set(parentAllowlist.map((name) => name.trim().toLowerCase()));
  return WAKE_SUBAGENT_READ_TOOLS.filter((name) => parent.has(name));
}

/** The child's permission policy: read-only under the parent's root. */
export function resolveWakeSubagentPermissionPolicy(params: {
  parent?: PreparedSessionPermissionPolicy;
  workspaceDir?: string;
}): PreparedSessionPermissionPolicy | undefined {
  const root = params.parent?.root ?? params.workspaceDir?.trim();
  return root ? Object.freeze({ mode: "read-only", root }) : undefined;
}
