import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sessionCookie, type SessionSettings } from '../src/modules/auth/session.ts';

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * 60 * 60 * 1000,
  driverAbsoluteMs: 7 * 24 * 60 * 60 * 1000,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * 60 * 60 * 1000,
};

describe('session cookie', () => {
  it('sets httpOnly, lax, and the driver absolute lifetime', () => {
    const cookie = sessionCookie(settings);
    assert.equal(cookie.name, 'fsid');
    assert.equal(cookie.rolling, true);
    assert.equal(cookie.cookie.httpOnly, true);
    assert.equal(cookie.cookie.secure, false);
    assert.equal(cookie.cookie.sameSite, 'lax');
    assert.equal(cookie.cookie.path, '/');
    assert.equal(cookie.cookie.maxAge, settings.driverAbsoluteMs);
    assert.equal(cookie.cookie.domain, undefined);

    const production = sessionCookie({
      ...settings,
      cookieName: '__Host-fsid',
      secureCookie: true,
    });
    assert.equal(production.name, '__Host-fsid');
    assert.equal(production.cookie.secure, true);
    assert.equal(production.cookie.path, '/');
  });
});
