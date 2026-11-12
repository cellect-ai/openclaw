import {
  hasTopLevelShellControlOperator,
  splitShellArgSpans,
  type ShellArgSpan,
} from "openclaw/plugin-sdk/process-runtime";

const SOURCE_LOCK_ENV = "FI_SOURCE_LOCK_CAPABILITY";
const MAX_BOUND_WAKES = 64;
const WAKE_TOKEN = /^slw:[^:\s]{1,200}:[A-Za-z0-9_-]{43}$/;
const CREATE_WORDS = ["cellect", "fi", "build", "rfi", "create"] as const;
/** Tool session for one mail-wake run. The thread prefix alone is not a run. */
const MAIL_WAKE_RUN_SESSION = /^agent:[^:\s]+:hook:fi-mail:[^:\s]+:run:\S+$/;
const FLAG_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** Same symbol the gateway uses. This plugin does not import gateway source. */
const BINDER = Symbol.for("cellect.mailWakeSourceLock");

type MailWakeSourceLockBinder = {
  bind(sessionKey: string, token: string, slackUserId?: string): void;
  read(sessionKey: string | undefined): string | undefined;
};

type GlobalBinder = typeof globalThis & {
  [BINDER]?: MailWakeSourceLockBinder;
};

const SLACK_USER_ID = /^U[A-Z0-9]{8,}$/;
type BoundWake = { token: string; slackUserId?: string };
const bound = new Map<string, BoundWake>();

function bind(sessionKey: string, token: string, slackUserId?: string): void {
  if (!sessionKey || !WAKE_TOKEN.test(token)) return;
  const requester = slackUserId?.trim().toUpperCase();
  if (bound.has(sessionKey)) bound.delete(sessionKey);
  bound.set(sessionKey, {
    token,
    ...(requester && SLACK_USER_ID.test(requester) ? { slackUserId: requester } : {}),
  });
  while (bound.size > MAX_BOUND_WAKES) {
    const oldest = bound.keys().next().value;
    if (oldest === undefined) break;
    bound.delete(oldest);
  }
}

function read(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  return bound.get(sessionKey)?.token;
}

/** Receipt bound to this exact run, if the gateway remembered one. */
export function mailWakeSourceLockToken(sessionKey: string | undefined): string | undefined {
  return read(sessionKey);
}

/** Slack member Fi named for this wake. Absent once the receipt is gone. */
export function mailWakeSourceLockRequester(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  return bound.get(sessionKey)?.slackUserId;
}

(globalThis as GlobalBinder)[BINDER] = { bind, read };

/** Drops process-local receipts. A gateway restart is this empty map. */
export function resetMailWakeSourceLocksForTests(): void {
  bound.clear();
}

export function isMailWakeRunSession(sessionKey: string | undefined): boolean {
  return Boolean(sessionKey && MAIL_WAKE_RUN_SESSION.test(sessionKey));
}

export type StampedMailWakeCreate =
  | { params: Record<string, unknown> }
  | { block: true; blockReason: string };

const MISSING_RECEIPT =
  "Mail-wake rfi create has no bound receipt for this run. Rebind the wake; the create was not run.";
const UNSUPPORTED_COMMAND =
  "Mail-wake rfi create must be a single packaged command. Compound or unsupported commands are refused.";

function withoutSourceLockEnv(env: unknown): {
  env: Record<string, unknown> | undefined;
  changed: boolean;
} {
  if (!env || typeof env !== "object" || Array.isArray(env))
    return { env: undefined, changed: false };
  const next = { ...(env as Record<string, unknown>) };
  let changed = false;
  for (const key of Object.keys(next)) {
    if (key.toUpperCase() === SOURCE_LOCK_ENV) {
      delete next[key];
      changed = true;
    }
  }
  return { env: next, changed };
}

type CreateParse =
  | { kind: "exact"; spans: ShellArgSpan[] }
  | { kind: "create-unsupported" }
  | { kind: "other" };

function isOperator(token: string): boolean {
  return token === "&&" || token === "||" || token === "|" || token === ";" || token === "&";
}

function startsCreate(argv: readonly string[], index: number): boolean {
  if (index !== 0 && !isOperator(argv[index - 1] ?? "")) return false;
  return CREATE_WORDS.every((word, offset) => argv[index + offset] === word);
}

function wakeFlagAt(argv: readonly string[], index: number): number {
  const token = argv[index] ?? "";
  if (token === "--wake-capability") {
    const next = argv[index + 1];
    return next !== undefined && !next.startsWith("--") ? 2 : 1;
  }
  if (token.startsWith("--wake-capability=")) return 1;
  return 0;
}

function isExactCreate(spans: readonly ShellArgSpan[]): boolean {
  if (spans.length < CREATE_WORDS.length) return false;
  if (!CREATE_WORDS.every((word, index) => spans[index]?.value === word)) return false;
  for (let index = CREATE_WORDS.length; index < spans.length; index += 1) {
    const token = spans[index]?.value ?? "";
    const consumed = wakeFlagAt(
      spans.map((span) => span.value),
      index,
    );
    if (consumed > 0) {
      index += consumed - 1;
      continue;
    }
    if (!token.startsWith("--") || token === "--") return false;
    const equals = token.indexOf("=");
    const name = token.slice(2, equals === -1 ? undefined : equals);
    if (!FLAG_NAME.test(name)) return false;
    if (equals === -1) {
      const next = spans[index + 1]?.value;
      if (next !== undefined && !next.startsWith("--")) index += 1;
    }
  }
  return true;
}

function parseCreate(command: string): CreateParse {
  const spans = splitShellArgSpans(command);
  if (!spans || hasTopLevelShellControlOperator(command)) {
    const argv = spans?.map((span) => span.value) ?? [];
    return argv.some((_, index) => startsCreate(argv, index))
      ? { kind: "create-unsupported" }
      : { kind: "other" };
  }
  if (isExactCreate(spans)) return { kind: "exact", spans };
  const argv = spans.map((span) => span.value);
  if (argv.some((_, index) => startsCreate(argv, index))) return { kind: "create-unsupported" };
  return { kind: "other" };
}

function exciseSpans(raw: string, spans: readonly ShellArgSpan[]): string {
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  let out = "";
  let cursor = 0;
  for (const span of ordered) {
    let cut = span.start;
    while (cut > cursor && (raw[cut - 1] === " " || raw[cut - 1] === "\t")) cut -= 1;
    out += raw.slice(cursor, cut);
    cursor = span.end;
  }
  out += raw.slice(cursor);
  return out.trim();
}

/**
 * Host receipt for one packaged `cellect fi build rfi create`.
 * Quoted arguments keep their original bytes. A mail-wake run with no
 * receipt is refused. Other commands and manual creates are left alone.
 * Direct curl is not covered here.
 */
export function stampMailWakeRfiCreate(
  sessionKey: string | undefined,
  params: Record<string, unknown>,
): StampedMailWakeCreate | undefined {
  const command = typeof params.command === "string" ? params.command : "";
  if (!command) return undefined;
  const parsed = parseCreate(command);
  const mailWake = isMailWakeRunSession(sessionKey);
  if (parsed.kind === "other") return undefined;
  if (!mailWake) return undefined;
  if (parsed.kind === "create-unsupported")
    return { block: true, blockReason: UNSUPPORTED_COMMAND };
  const token = read(sessionKey);
  if (!token || !WAKE_TOKEN.test(token)) return { block: true, blockReason: MISSING_RECEIPT };
  const drop: ShellArgSpan[] = [];
  const argv = parsed.spans.map((span) => span.value);
  for (let index = CREATE_WORDS.length; index < parsed.spans.length; index += 1) {
    const consumed = wakeFlagAt(argv, index);
    if (consumed === 0) continue;
    drop.push(...parsed.spans.slice(index, index + consumed));
    index += consumed - 1;
  }
  const { env, changed } = withoutSourceLockEnv(params.env);
  const next: Record<string, unknown> = {
    ...params,
    command: `${exciseSpans(command, drop)} --wake-capability ${token}`,
  };
  if (changed) next.env = env;
  return { params: next };
}
