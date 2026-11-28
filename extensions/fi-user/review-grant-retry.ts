const RATE_LIMIT_RETRIES = 2;
const RETRY_AFTER_CAP_MS = 5_000;
const RETRY_AFTER_DEFAULT_MS = 1_000;

/** The server's `retry-after` (seconds or an HTTP date), capped; one second when absent. */
function retryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) {
    return RETRY_AFTER_DEFAULT_MS;
  }
  const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds)
    ? Math.min(Math.max(seconds * 1000, 0), RETRY_AFTER_CAP_MS)
    : RETRY_AFTER_DEFAULT_MS;
}

/**
 * POST the personal-review grant, waiting out a 429 (at most two retries, each wait capped).
 * The invocation is rechecked before every request and after every wait.
 */
export async function postReviewGrant(
  url: string,
  broker: string,
  body: string,
  assertCurrent: () => void,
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
    if (response.status !== 429 || retries >= RATE_LIMIT_RETRIES) {
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, retryAfterMs(response)));
  }
}
