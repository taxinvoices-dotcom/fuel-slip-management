import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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

describe('password hash', { concurrency: 1 }, () => {
  it('stores an Argon2id hash and verifies it', async () => {
    const password = 'dev-fuel-slip';
    const hashed = await hashPassword(password);
    assert.match(hashed, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    assert.equal(await verifyPassword(hashed, password), true);
    assert.equal(await verifyPassword(hashed, 'another-password'), false);
    const again = await hashPassword(password);
    assert.notEqual(hashed, again);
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
      assert.equal(await verifyPassword(hashed, 'wrong-password-1'), false);
      wrongSamples.push(performance.now() - wrongStarted);
      const missingStarted = performance.now();
      assert.equal(await verifyPassword(undefined, 'wrong-password-1'), false);
      missingSamples.push(performance.now() - missingStarted);
    }
    const wrongMs = medianMs(wrongSamples);
    const missingMs = medianMs(missingSamples);
    assert.ok(missingMs > wrongMs * 0.4);
    assert.ok(wrongMs > missingMs * 0.4);
  });
});

describe('password policy', () => {
  it('rejects a short password, a common password, and one that contains the person', () => {
    assert.ok(loadCommonPasswords().size >= 10_000);
    assert.equal(checkPasswordPolicy('short', identity), 'TOO_SHORT');
    assert.equal(checkPasswordPolicy('1234567890', identity), 'COMMON_PASSWORD');
    assert.equal(checkPasswordPolicy('hello-admin-extra', identity), 'CONTAINS_IDENTITY');
    assert.equal(checkPasswordPolicy('uses-admin@dev.example-1', identity), 'CONTAINS_IDENTITY');
    assert.equal(checkPasswordPolicy('dev-fuel-slip', identity), null);
  });
});
