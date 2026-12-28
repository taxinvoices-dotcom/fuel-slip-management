import { describe, expect, it } from 'vitest';
import {
  checkPasswordPolicy,
  hashPassword,
  loadCommonPasswords,
  verifyPassword,
} from '../src/modules/auth/password.ts';

const identity = { email: 'admin@dev.example', name: 'Dev Admin' };

/**
 * WHY: the middle sample ignores one timing spike. The dummy-hash check compares those
 * middle values, so a single slow Argon2 run does not look like a missing-user shortcut.
 */
function medianMs(samples: number[]): number {
  const ordered = [...samples].sort((left, right) => left - right);
  const middle = ordered[1];
  if (middle === undefined) {
    throw new Error('median needs three samples');
  }
  return middle;
}

describe('password hash', () => {
  it('stores an Argon2id hash and verifies it', async () => {
    const password = 'dev-fuel-slip';
    const hashed = await hashPassword(password);
    expect(hashed).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hashed, password)).toBe(true);
    expect(await verifyPassword(hashed, 'another-password')).toBe(false);
    const again = await hashPassword(password);
    expect(hashed).not.toBe(again);
  });

  it('verifies a missing user against the dummy hash and still rejects', async () => {
    const hashed = await hashPassword('dev-fuel-slip');
    // WHY: one pair of timings can swing when another test stalls the CPU. Three samples
    // and the median keep the dummy-hash check, and one slow verify cannot fail it.
    await verifyPassword(hashed, 'wrong-password-1');
    await verifyPassword(undefined, 'wrong-password-1');
    const wrongSamples: number[] = [];
    const missingSamples: number[] = [];
    for (let sample = 0; sample < 3; sample += 1) {
      const wrongStarted = performance.now();
      expect(await verifyPassword(hashed, 'wrong-password-1')).toBe(false);
      wrongSamples.push(performance.now() - wrongStarted);
      const missingStarted = performance.now();
      expect(await verifyPassword(undefined, 'wrong-password-1')).toBe(false);
      missingSamples.push(performance.now() - missingStarted);
    }
    const wrongMs = medianMs(wrongSamples);
    const missingMs = medianMs(missingSamples);
    expect(missingMs).toBeGreaterThan(wrongMs * 0.4);
    expect(wrongMs).toBeGreaterThan(missingMs * 0.4);
    // WHY: the dummy hash matches this password. A missing account must still fail,
    // or a mutant could treat "no user" as a match when Argon2 says the password fits.
    expect(await verifyPassword(undefined, 'dummy-password-not-for-login')).toBe(false);
  });
});

describe('password policy', () => {
  it('rejects a short password, a common password, and one that contains the person', () => {
    const words = loadCommonPasswords();
    expect(words.size).toBeGreaterThanOrEqual(10_000);
    // WHY: the list is cached. A second load must return the same set, and a letter
    // password must still match after the file has been lowercased.
    expect(loadCommonPasswords()).toBe(words);
    expect(words.has('qwertyuiop')).toBe(true);
    expect(words.has('')).toBe(false);
    expect(checkPasswordPolicy('short', identity)).toBe('TOO_SHORT');
    expect(checkPasswordPolicy('1234567890', identity)).toBe('COMMON_PASSWORD');
    expect(checkPasswordPolicy('  QWERTYUIOP  ', identity)).toBe('COMMON_PASSWORD');
    expect(
      checkPasswordPolicy('hello-admin-extra', { email: 'pat@example.com', name: 'Dev Admin' }),
    ).toBe('CONTAINS_IDENTITY');
    expect(checkPasswordPolicy('uses-admin@dev.example-1', identity)).toBe('CONTAINS_IDENTITY');
    expect(checkPasswordPolicy('dev-fuel-slip', identity)).toBe(null);
  });

  it('ignores a short name part and still rejects the full email local part', () => {
    expect(loadCommonPasswords().has('qwertyuiop')).toBe(true);
    expect(checkPasswordPolicy('long-enough-password', { email: 'ab@x.co', name: 'Ed' })).toBe(
      null,
    );
    expect(
      checkPasswordPolicy('xxdevadminyy1', { email: 'devadmin@example.com', name: 'Pat' }),
    ).toBe('CONTAINS_IDENTITY');
    expect(checkPasswordPolicy('  padded-ok-99  ', identity)).toBe(null);
  });

  it('uses the length, blocklist, and identity limits at the boundary', () => {
    expect(loadCommonPasswords().has('qwertyuiop')).toBe(true);
    expect(checkPasswordPolicy('123456789', identity)).toBe('TOO_SHORT');
    expect(checkPasswordPolicy('  1234567  ', identity)).toBe('TOO_SHORT');
    expect(checkPasswordPolicy('Unique-ok1', identity)).toBe(null);
    expect(checkPasswordPolicy('QWERTYUIOP', { email: 'pat@example.com', name: 'Zed' })).toBe(
      'COMMON_PASSWORD',
    );
    expect(checkPasswordPolicy('xxannyyzz1', { email: 'bo@example.com', name: 'Ann' })).toBe(null);
    expect(checkPasswordPolicy('xxannayyz1', { email: 'cy@example.com', name: 'Bo Anna' })).toBe(
      'CONTAINS_IDENTITY',
    );
    expect(checkPasswordPolicy('xxal byy12', { email: 'bo@example.com', name: 'Al B' })).toBe(
      'CONTAINS_IDENTITY',
    );
    expect(checkPasswordPolicy('xxabcdyy12', { email: 'abcd@example.com', name: 'Bo' })).toBe(
      'CONTAINS_IDENTITY',
    );
    expect(checkPasswordPolicy('xxab@xyy12', { email: '  ab@x  ', name: 'Bo' })).toBe(
      'CONTAINS_IDENTITY',
    );
    expect(checkPasswordPolicy('xxabcyyy12', { email: 'abc', name: 'Bo' })).toBe(null);
    expect(
      checkPasswordPolicy('long pat lee xx', { email: 'bo@example.com', name: '  Pat Lee  ' }),
    ).toBe('CONTAINS_IDENTITY');
  });
});
