import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isLoginLocked, toAuthProfile, type AuthUser } from '../src/modules/auth/account.ts';
import { lockDurationMs, retryAfterSeconds } from '../src/modules/auth/lockout.ts';

const MINUTE = 60 * 1000;

describe('lock duration', () => {
  it('locks for one minute, then five, then fifteen', () => {
    assert.equal(lockDurationMs(4), null);
    assert.equal(lockDurationMs(5), MINUTE);
    assert.equal(lockDurationMs(6), null);
    assert.equal(lockDurationMs(10), 5 * MINUTE);
    assert.equal(lockDurationMs(15), 15 * MINUTE);
    assert.equal(lockDurationMs(20), 15 * MINUTE);
  });

  it('rounds the remaining lock up to a whole second', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const lockedUntil = new Date(now.getTime() + 60_100);
    assert.equal(retryAfterSeconds(lockedUntil, now), 61);
    assert.equal(retryAfterSeconds(now, now), 0);
  });
});

function sampleUser(role: AuthUser['role'], lockedUntil: Date | null = null): AuthUser {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Sam Ndlovu',
    email: 'sam.ndlovu@example.com',
    role,
    passwordHash: 'stored-hash',
    isActive: true,
    mustChangePassword: true,
    totpEnabled: false,
    failedAttempts: 5,
    lockedUntil,
  };
}

describe('auth profile', () => {
  it('requires a second factor for finance and admin only', () => {
    assert.equal(toAuthProfile(sampleUser('driver')).mfaRequired, false);
    assert.equal(toAuthProfile(sampleUser('finance')).mfaRequired, true);
    assert.equal(toAuthProfile(sampleUser('admin')).mfaRequired, true);
    assert.equal(toAuthProfile(sampleUser('finance')).mfaEnrolled, false);
    assert.equal('passwordHash' in toAuthProfile(sampleUser('driver')), false);
  });

  it('treats a lock in the future as closed and a past lock as open', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    assert.equal(isLoginLocked(sampleUser('driver', new Date(now.getTime() + 1000)), now), true);
    assert.equal(isLoginLocked(sampleUser('driver', now), now), false);
    assert.equal(isLoginLocked(sampleUser('driver', null), now), false);
  });
});
