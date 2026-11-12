/**
 * Host receipt for one shared-mail wake. The hooks caller sets it. It is not
 * read from the prompt, not written into a sandbox environment, and not stored
 * on the cron job. The fi-user plugin registers the binder at load.
 */
const MAIL_WAKE_HOOK = "hook:fi-mail:";
const SOURCE_LOCK_TOKEN = /^slw:[^:\s]{1,200}:[A-Za-z0-9_-]{43}$/;
const BINDER = Symbol.for("cellect.mailWakeSourceLock");

type MailWakeSourceLockBinder = {
  bind(hookKey: string, token: string): void;
  read(sessionKey: string | undefined): string | undefined;
};

type GlobalBinder = typeof globalThis & {
  [BINDER]?: MailWakeSourceLockBinder;
};

export function mailWakeHookKey(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  const at = sessionKey.indexOf(MAIL_WAKE_HOOK);
  if (at < 0) return undefined;
  return /^hook:fi-mail:[^:\s]+/.exec(sessionKey.slice(at))?.[0];
}

export function normalizeMailWakeSourceLock(
  payload: Record<string, unknown>,
  sessionKey: string | undefined,
): { ok: true; value: { sourceLockCapability?: string } } | { ok: false; error: string } {
  if (!Object.hasOwn(payload, "sourceLockCapability")) return { ok: true, value: {} };
  const raw = payload.sourceLockCapability;
  if (typeof raw !== "string") return { ok: false, error: "sourceLockCapability must be a string" };
  const token = raw.trim();
  if (!token) return { ok: false, error: "sourceLockCapability must not be blank" };
  if (!mailWakeHookKey(sessionKey)) {
    return { ok: false, error: "sourceLockCapability requires a hook:fi-mail: session" };
  }
  if (!SOURCE_LOCK_TOKEN.test(token))
    return { ok: false, error: "sourceLockCapability is not a wake receipt" };
  return { ok: true, value: { sourceLockCapability: token } };
}

export function registerMailWakeSourceLock(binder: MailWakeSourceLockBinder): void {
  (globalThis as GlobalBinder)[BINDER] = binder;
}

/**
 * Remember the receipt for this exact run session. The thread prefix is not
 * a key: two messages on one thread must not share a receipt. A gateway with
 * no fi-user plugin keeps the prompt copy.
 */
export function rememberMailWakeSourceLock(
  sessionKeys: Array<string | undefined>,
  token: string | undefined,
): void {
  if (!token) return;
  const binder = (globalThis as GlobalBinder)[BINDER];
  if (!binder) return;
  const seen = new Set<string>();
  for (const sessionKey of sessionKeys) {
    if (!sessionKey || seen.has(sessionKey)) continue;
    seen.add(sessionKey);
    binder.bind(sessionKey, token);
  }
}
