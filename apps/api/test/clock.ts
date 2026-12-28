import { vi } from 'vitest';

/**
 * WHY: lock-outs, session expiry, and Johannesburg day boundaries depend on the clock.
 * Only Date is faked. Freezing setTimeout would stall Postgres and MinIO, and the test
 * would hang instead of proving the boundary. Real timers return after the test so the
 * next file is not left on a frozen Date.
 */
export function freezeTime(iso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

/**
 * WHY: the test moves to an exact instant, such as one millisecond after a lock ends.
 * Adding to a real clock would race the machine and make the assertion flake.
 */
export function setTime(iso: string): void {
  vi.setSystemTime(new Date(iso));
}

export function advanceTime(ms: number): void {
  vi.setSystemTime(new Date(Date.now() + ms));
}

export function restoreTime(): void {
  vi.useRealTimers();
}

/**
 * WHY: the business day is the Johannesburg calendar date. 22:00 UTC is midnight there,
 * so a slip one minute earlier belongs to the previous day. The formatter uses en-CA
 * because that locale prints YYYY-MM-DD.
 */
export function johannesburgDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}
