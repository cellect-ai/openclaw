import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type {
  PluginHookExecRequestOwner,
  PluginHookRequesterContinuation,
  PluginHookSpawnedRequester,
} from "./hook-agent-context.types.js";
import type { PluginJsonValue } from "./host-hook-json.js";

export type PluginHookToolKind = "code_mode_exec";
export type PluginHookToolInputKind = "javascript" | "typescript";

export type PluginHookToolRequesterContext = {
  readonly channel?: string;
  readonly accountId?: string;
  readonly senderId?: string;
  readonly senderIsOwner?: boolean;
  readonly roleIds?: readonly string[];
  readonly deviceId?: string;
};

export type PluginHookToolContext = {
  /** Host-bound source receipt; never copied from model/tool arguments. */
  hookSourceLockCapability?: string;
  /** Original authenticated mail source target when execution is projected to cron. */
  hookMailWakeSessionKey?: string;
  hostMailWakeEnvironment?: "dev" | "staging" | "prod";
  /** Fi environment named by the authenticated hook; host context only. */
  hostHookFiEnvironment?: "dev" | "staging" | "prod";
  /** Live requester custody of a supported native task continuation. */
  requesterContinuation?: PluginHookRequesterContinuation;
  /** Host-owned lineage of a spawned child run. */
  spawnedFrom?: PluginHookSpawnedRequester;
  /** Parent channel metadata; grants no authority. */
  spawnedFromChannel?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  abortSignal?: AbortSignal;
  trace?: DiagnosticTraceContext;
  toolName: string;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  getSessionExtension?: (namespace: string) => PluginJsonValue | undefined;
  channelId?: string;
  requester?: PluginHookToolRequesterContext;
  trigger?: string;
  execRequestOwners?: readonly PluginHookExecRequestOwner[];
};

export type PluginHookBeforeToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  runId?: string;
  toolCallId?: string;
  attemptId?: string;
  derivedPaths?: readonly string[];
};
