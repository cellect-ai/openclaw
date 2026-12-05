import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";

/**
 * Webchat turns carry no gateway-verified person. The Fi widget embeds the
 * Fi-signed context credential it minted for the signed-in user; the gateway
 * remembers the latest one seen on each webchat session and snapshots it onto
 * the active runId on admission so a concurrent message on a shared session
 * cannot overwrite an active turn's requester credential mid-turn.
 */
const MAX_TRACKED_WEBCHAT_SESSIONS = 512;
const MAX_TRACKED_WEBCHAT_RUNS = 512;
const WEBCHAT_CONTEXT_TTL_MS = 60 * 60 * 1000;
const webchatContextTokens = new Map<string, { token: string; seenAt: number }>();
const webchatContextByRun = new Map<string, { token: string; seenAt: number }>();
const FI_CONTEXT_TOKEN =
  /"type"\s*:\s*"fi_context"[\s\S]{0,4000}?"token"\s*:\s*"([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"|"token"\s*:\s*"([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"[\s\S]{0,4000}?"type"\s*:\s*"fi_context"/;

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

export function rememberWebchatContext(sessionKey: string | undefined, content: string): void {
  if (!sessionKey || !content) {
    return;
  }
  const match = FI_CONTEXT_TOKEN.exec(content);
  const token = match?.[1] ?? match?.[2];
  if (token) {
    webchatContextTokens.delete(sessionKey);
    webchatContextTokens.set(sessionKey, { token, seenAt: Date.now() });
    trimMap(webchatContextTokens, MAX_TRACKED_WEBCHAT_SESSIONS);
  }
}

export function snapshotWebchatContextForRun(
  runId: string | undefined,
  sessionKey: string | undefined,
): void {
  if (!runId || !sessionKey) {
    return;
  }
  const entry = webchatContextTokens.get(sessionKey);
  if (!entry || Date.now() - entry.seenAt > WEBCHAT_CONTEXT_TTL_MS) {
    return;
  }
  webchatContextByRun.delete(runId);
  webchatContextByRun.set(runId, entry);
  trimMap(webchatContextByRun, MAX_TRACKED_WEBCHAT_RUNS);
}

export function releaseWebchatContextForRun(runId: string | undefined): void {
  if (runId) {
    webchatContextByRun.delete(runId);
  }
}

export function webchatContextToken(
  sessionKey: string | undefined,
  runId?: string,
): string | undefined {
  const now = Date.now();
  if (runId) {
    const runEntry = webchatContextByRun.get(runId);
    if (runEntry) {
      if (now - runEntry.seenAt > WEBCHAT_CONTEXT_TTL_MS) {
        webchatContextByRun.delete(runId);
        return undefined;
      }
      return runEntry.token;
    }
  }
  const entry = sessionKey ? webchatContextTokens.get(sessionKey) : undefined;
  if (!entry || now - entry.seenAt > WEBCHAT_CONTEXT_TTL_MS) {
    return undefined;
  }
  return entry.token;
}

export function registerWebchatContextLifecycle(api: OpenClawPluginApi): void {
  api.on("before_agent_reply", (_event, context) => {
    if (context.channelId === "webchat" && context.runId && context.sessionKey) {
      snapshotWebchatContextForRun(context.runId, context.sessionKey);
    }
    return undefined;
  });
  api.on("agent_end", (_event, context) => {
    releaseWebchatContextForRun(context.runId);
  });
}

let cachedEnvRaw: string | undefined;
let cachedEnvMap: Record<string, unknown> | undefined;

/** Parse and cache FI_THREADS_ENV_BY_ACCOUNT keyed by raw env string. */
export function parseMatrixAccountEnvironments(): Record<string, unknown> | undefined {
  const raw = process.env.FI_THREADS_ENV_BY_ACCOUNT ?? "{}";
  if (raw === cachedEnvRaw) {
    return cachedEnvMap;
  }
  cachedEnvRaw = raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    cachedEnvMap =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
  } catch {
    cachedEnvMap = undefined;
  }
  return cachedEnvMap;
}
