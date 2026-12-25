import type { ConversationRecallContext } from "../agents/conversation-recall.types.js";
import type { ToolFsPolicy } from "../agents/tool-fs-policy.types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { ConversationReadInvocationOrigin } from "../channels/plugins/conversation-read-origin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { HookEntry } from "../hooks/types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import type { MemoryAudience } from "./memory-provider-types.js";
import type { PluginRequesterModels } from "./model-catalog.types.js";

export type OpenClawPluginActiveModelContext = {
  provider?: string;
  modelId?: string;
  modelRef?: string;
};

export type OpenClawPluginToolDelivery = {
  send: (params: { text?: string; mediaUrl?: string }) => Promise<void>;
};

export type OpenClawPluginToolSandbox = {
  workspaceDir: string;
  installedSkillRoots: Readonly<Record<string, string>>;
  run: (params: {
    argv: readonly string[];
    input?: string;
    signal?: AbortSignal;
    maxOutputBytes?: number;
  }) => Promise<{ stdout: string; stderr: string; code: number }>;
};

export type OpenClawPluginToolModelExecution = {
  readonly cliEntryPath: string;
  run: <T>(
    selection: { model: string | null; explicit: boolean },
    action: (scope: {
      signal: AbortSignal;
      assertCurrent: () => void;
      model: string;
      agentId: string;
    }) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
};

export type OpenClawPluginToolAuthQuery = {
  credentialType?: "api_key" | "oauth" | "token";
};

type OpenClawPluginToolContextBase = {
  config?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig | undefined;
  fsPolicy?: ToolFsPolicy;
  workspaceDir?: string;
  agentDir?: string;
  agentId?: string;
  sessionKey?: string;
  approvalReviewerDeviceIds?: readonly string[];
  sessionId?: string;
  runId?: string;
  inputProvenance?: InputProvenance;
  backgroundRun?: { sourceSessionKey: string; ownerPluginId?: string };
  toolBindings?: Readonly<Record<string, unknown>>;
  activeProjectKeys?: readonly string[];
  conversationRecall?: ConversationRecallContext;
  activeModel?: OpenClawPluginActiveModelContext;
  browser?: {
    sandboxBridgeUrl?: string;
    allowHostControl?: boolean;
    allowLocalLoopback?: boolean;
    assertLocalLoopbackCurrent?: () => void;
  };
  messageChannel?: string;
  agentAccountId?: string;
  hasAuthForProvider?: (providerId: string, query?: OpenClawPluginToolAuthQuery) => boolean;
  resolveApiKeyForProvider?: (
    providerId: string,
    query?: OpenClawPluginToolAuthQuery,
  ) => Promise<string | undefined>;
  deliveryContext?: DeliveryContext;
  delivery?: OpenClawPluginToolDelivery;
  nativeChannelId?: string;
  /** Host-supplied platform-native message id for the active inbound turn, not tool arguments. */
  currentMessageId?: string | number;
  requesterSenderId?: string;
  requesterProfile?: Readonly<{ id: string }>;
  senderIsOwner?: boolean;
  /**
   * Opaque Fi shadow-turn attestation forwarded by the authenticated hooks
   * caller. Present only on the isolated run a `hook:fi-shadow:` hook started.
   * The gateway does not verify it; Fi does.
   */
  hookRequesterAttestation?: string;
  /** Host-bound opaque receipt for the exact active generic mail-wake run. */
  hookSourceLockCapability?: string;
  /** Original authenticated mail source target when execution is projected to cron. */
  hookMailWakeSessionKey?: string;
  hostMailWakeEnvironment?: "dev" | "staging" | "prod";
  /** The Fi environment the authenticated hook of this run named; host context only. */
  hostHookFiEnvironment?: "dev" | "staging" | "prod";
  /** Authenticated construction or guest hook environment, never model content. */
  fiEnvironment?: "dev" | "staging" | "prod";
  memoryAudience?: MemoryAudience;
  memoryFlush?: { flushId: string };
  resolveUserMessageExcerpt?: (excerpt: string) => string | undefined;
  assertMemoryAudienceCurrent?: () => void;
  assertInvocationCurrent?: () => void;
  assertInputCommitAllowed?: () => void;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  sandboxed?: boolean;
  sandboxWorkspaceWritable?: boolean;
  assertCompleteResult?: (text: string) => void;
  sandbox?: OpenClawPluginToolSandbox;
  modelExecution?: OpenClawPluginToolModelExecution;
  oneShotCliRun?: boolean;
};

export type OpenClawPluginToolContext<Version extends 1 | 2 = 1> = Version extends 2
  ? OpenClawPluginToolContextBase & {
      assertInvocationCurrent: () => void;
      sessionExec?: (input: {
        argv: readonly string[];
        timeoutSeconds?: number;
        signal?: AbortSignal;
      }) => ReturnType<AnyAgentTool["execute"]>;
      runtimeContext?: { models?: PluginRequesterModels };
    }
  : OpenClawPluginToolContextBase;

export type OpenClawPluginToolFactory<Version extends 1 | 2 = 1> = Version extends 2
  ? {
      contextVersion: 2;
      create: (ctx: OpenClawPluginToolContext<2>) => ReturnType<OpenClawPluginToolFactory>;
    }
  : (ctx: OpenClawPluginToolContext) => AnyAgentTool | AnyAgentTool[] | null | undefined;

export type OpenClawPluginToolOptions = {
  name?: string;
  names?: string[];
  optional?: boolean;
  verifyRead?: (result: object) => boolean;
  workspaceAccess?: boolean | "execute";
  promptGuidance?: string;
};

export type OpenClawPluginHookOptions = {
  entry?: HookEntry;
  name?: string;
  description?: string;
  register?: boolean;
};
