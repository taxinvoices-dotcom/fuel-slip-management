/**
 * WHY: the scale test runs on the laptop, and the API runs in Docker. A disk stall can
 * freeze the containers while the laptop clock keeps counting. fetch then sits until the
 * proxy finally answers, and the test timeout fires before the retry loop can send the
 * same idempotency key again. Aborting the wait lets that loop continue after the stall.
 */
export const SCALE_FETCH_TIMEOUT_MS = 160_000;

/**
 * WHY: this laptop has stalled Docker writes for about 12 minutes. A 240 second upload
 * budget ends while the containers are still frozen, and the slip is never stored.
 */
export const SCALE_UPLOAD_DEADLINE_MS = 20 * 60_000;

/**
 * WHY: a 429 without Retry-After is a finished refusal. A 503 is the busy answer, with
 * or without that header, and the same idempotency key can still store the slip. A 504
 * from the proxy is the same kind of unfinished upload.
 */
export function uploadShouldRetry(status: number, retryAfterHeader: string | null): boolean {
  if (status === 429) {
    const retryAfter = Number(retryAfterHeader);
    return Number.isFinite(retryAfter) && retryAfter > 0;
  }
  return status === 503 || status >= 500;
}

/**
 * WHY: Retry-After is the wait the API named. Other failures use a short backoff so a
 * hundred retries do not land in the same millisecond.
 */
export function uploadRetryDelayMs(
  status: number,
  retryAfterHeader: string | null,
  attempt: number,
): number {
  if (status === 503 || status === 429) {
    const retryAfter = Number(retryAfterHeader);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return retryAfter * 1000;
    }
  }
  return 400 * (attempt + 1);
}

/**
 * WHY: a hung proxy must not hold the upload past the fetch budget. The abort is a
 * failed attempt, and the caller sends the same idempotency key again.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = SCALE_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}
