/** Minutes to wait after attempt 1, 2, 3, and every later retry before the last failure. */
export const BACKOFF_MINUTES = [1, 5, 30, 120] as const;

/** WHY: six tries is the point where a bad address stops blocking the queue. */
export const MAX_DELIVERY_ATTEMPTS = 6;

/**
 * WHY: the waits are 1, 5, 30, and 120 minutes. A tight loop would hammer Mailpit or
 * Resend, and a row that is due again immediately would sit at the front of the queue
 * and delay every newer slip. Attempt 5 reuses the longest wait. Attempt 6 does not wait.
 */
export function backoffMinutes(attempts: number): number {
  const index = Math.min(Math.max(attempts, 1), BACKOFF_MINUTES.length) - 1;
  return BACKOFF_MINUTES[index] ?? 120;
}
