const MINUTE_MS = 60 * 1000;

/**
 * WHY: five failures is a mistype, so the first pause is one minute. The next block of five
 * is five minutes. Every later block is fifteen minutes. The count is stored on the user
 * row, so a second API server enforces the same lock. A pause kept only in memory would
 * reset when that process restarts.
 */
export function lockDurationMs(failedAttempts: number): number | null {
  if (!Number.isInteger(failedAttempts) || failedAttempts < 5 || failedAttempts % 5 !== 0) {
    return null;
  }
  const block = failedAttempts / 5;
  if (block === 1) {
    return MINUTE_MS;
  }
  if (block === 2) {
    return 5 * MINUTE_MS;
  }
  return 15 * MINUTE_MS;
}

/**
 * WHY: Retry-After is whole seconds. A lock that has already passed reports zero so the
 * caller treats the account as open. Rounding down would tell a client to retry while the
 * lock is still in the future.
 */
export function retryAfterSeconds(lockedUntil: Date, now: Date): number {
  const remainingMs = lockedUntil.getTime() - now.getTime();
  if (remainingMs <= 0) {
    return 0;
  }
  return Math.ceil(remainingMs / 1000);
}
