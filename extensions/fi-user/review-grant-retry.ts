import { setTimeout as delay } from "node:timers/promises";

const MAX_WAIT_MS = 5_000;
const RATE_LIMIT_RETRIES = 2;

/** One wait budget per tool execution, shared by every grant request it makes. */
export function newGrantWaitBudget(): { remainingMs: number } {
  return { remainingMs: MAX_WAIT_MS };
}

/** `retry-after` seconds in ms; anything but a positive integer counts as one second. */
function retryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after")?.trim() ?? "";
  const seconds = /^\d+$/.test(header) ? Number(header) : 0;
  return (seconds > 0 ? seconds : 1) * 1_000;
}

/**
 * POST the personal-review grant, waiting out a 429 (at most two retries). A `retry-after`
 * longer than the remaining shared budget returns the 429 at once, never retrying early.
 * The invocation is rechecked before every request; the wait ends with `signal`.
 */
export async function postReviewGrant(
  url: string,
  broker: string,
  body: string,
  assertCurrent: () => void,
  budget = newGrantWaitBudget(),
  signal?: AbortSignal,
  sleep: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, s) =>
    delay(ms, undefined, s ? { signal: s } : undefined),
): Promise<Response> {
  for (let retries = 0; ; retries += 1) {
    assertCurrent();
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${broker}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    const wait = retryAfterMs(response);
    if (response.status !== 429 || retries >= RATE_LIMIT_RETRIES || wait > budget.remainingMs) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    budget.remainingMs -= wait;
    await sleep(wait, signal);
  }
}
