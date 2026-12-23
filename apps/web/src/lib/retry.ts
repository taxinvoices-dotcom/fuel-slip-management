const BASE_DELAY_MS = 2000;
const MAX_DELAY_MS = 60_000;

/**
 * WHY: a dropped radio or a busy API can succeed a few seconds later, so those
 * failures wait and try again. A 400 or a 409 is a finished answer. Retrying it
 * would send the same bad form, or hide the duplicate question the driver must answer.
 */
export function shouldRetryUpload(status: number | undefined): boolean {
  if (status === undefined || status === 0) {
    return true;
  }
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * WHY: the wait doubles after each failure, from 2 seconds up to 60, and a little
 * jitter stops every phone retrying on the same second after a tower comes back.
 * Retry-After is the server's own wait, so it wins over the local schedule.
 */
export function retryDelayMs(
  attempts: number,
  retryAfterSeconds?: number,
  random: () => number = Math.random,
): number {
  if (
    retryAfterSeconds !== undefined &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds >= 0
  ) {
    return Math.round(retryAfterSeconds * 1000);
  }
  const exponent = Math.max(0, attempts - 1);
  const base = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** exponent);
  const jitter = Math.floor(random() * Math.min(1000, base * 0.25));
  return Math.min(MAX_DELAY_MS, base + jitter);
}

export function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (header === null || header === '') {
    return undefined;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : undefined;
}
