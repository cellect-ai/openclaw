const SOURCE_LOCK_ENV = "FI_SOURCE_LOCK_CAPABILITY";
const MAX_BOUND_WAKES = 64;
/** Same symbol the gateway uses. This plugin does not import gateway source. */
const BINDER = Symbol.for("cellect.mailWakeSourceLock");

type MailWakeSourceLockBinder = {
  bind(hookKey: string, token: string): void;
  read(sessionKey: string | undefined): string | undefined;
};

type GlobalBinder = typeof globalThis & {
  [BINDER]?: MailWakeSourceLockBinder;
};

type BoundWake = { hookKey: string; token: string };
const bound: BoundWake[] = [];

function bind(hookKey: string, token: string): void {
  const existing = bound.findIndex((entry) => entry.hookKey === hookKey);
  if (existing >= 0) bound.splice(existing, 1);
  bound.push({ hookKey, token });
  if (bound.length > MAX_BOUND_WAKES) bound.shift();
}

function read(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  let match: BoundWake | undefined;
  for (const entry of bound) {
    if (
      sessionKey.includes(entry.hookKey) &&
      (!match || entry.hookKey.length > match.hookKey.length)
    ) {
      match = entry;
    }
  }
  return match?.token;
}

(globalThis as GlobalBinder)[BINDER] = { bind, read };

function isRfiCreate(command: string): boolean {
  return /(^|\s)cellect(\s|$)/.test(command) && /\brfi\s+create\b/.test(command);
}

function withoutModelWakeFlag(command: string): string {
  return command
    .replace(/(?:^|\s)--wake-capability(?:=[^\s]*|\s+(?!-)[^\s]+)?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

/**
 * Force the host receipt onto a packaged RFI create. Other commands, including
 * mail-triage, keep the flag the model passed. The receipt is never copied
 * into the command environment.
 */
export function stampMailWakeRfiCreate(
  sessionKey: string | undefined,
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const token = read(sessionKey);
  const command = typeof params.command === "string" ? params.command : "";
  if (!token || !isRfiCreate(command)) return undefined;
  const { env, changed } = withoutSourceLockEnv(params.env);
  const next: Record<string, unknown> = {
    ...params,
    command: `${withoutModelWakeFlag(command)} --wake-capability ${token}`,
  };
  if (changed) next.env = env;
  return next;
}
