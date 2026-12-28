import { afterEach, describe, expect, it } from 'vitest';
import { isLoginLocked, type AuthUser } from '../src/modules/auth/account.ts';
import { retryAfterSeconds } from '../src/modules/auth/lockout.ts';
import { advanceTime, freezeTime, johannesburgDate, restoreTime } from './clock.ts';

afterEach(() => {
  restoreTime();
});

function lockedUser(lockedUntil: Date): AuthUser {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Sam Ndlovu',
    email: 'sam.ndlovu@example.com',
    role: 'driver',
    passwordHash: 'stored-hash',
    isActive: true,
    mustChangePassword: false,
    totpEnabled: false,
    failedAttempts: 5,
    lockedUntil,
  };
}

describe('test clock', () => {
  it('opens a lock only after the frozen minute has passed', () => {
    freezeTime('2026-12-10T12:00:00.000Z');
    const lockedUntil = new Date('2026-12-10T12:01:00.000Z');
    expect(isLoginLocked(lockedUser(lockedUntil), new Date())).toBe(true);
    expect(retryAfterSeconds(lockedUntil, new Date())).toBe(60);
    advanceTime(60_000);
    expect(isLoginLocked(lockedUser(lockedUntil), new Date())).toBe(false);
    expect(retryAfterSeconds(lockedUntil, new Date())).toBe(0);
  });

  it('keeps a staff session inside thirty idle minutes and expires it after', () => {
    freezeTime('2026-12-10T12:00:00.000Z');
    const lastSeen = Date.now();
    const staffIdleMs = 30 * 60 * 1000;
    advanceTime(staffIdleMs);
    expect(Date.now() - lastSeen > staffIdleMs).toBe(false);
    advanceTime(1);
    expect(Date.now() - lastSeen > staffIdleMs).toBe(true);
  });

  it('moves the Johannesburg day at 22:00 UTC', () => {
    freezeTime('2026-12-01T21:59:00.000Z');
    expect(johannesburgDate()).toBe('2026-12-01');
    advanceTime(60_000);
    expect(johannesburgDate()).toBe('2026-12-02');
  });
});
