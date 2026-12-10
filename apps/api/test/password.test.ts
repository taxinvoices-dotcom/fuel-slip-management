import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkPasswordPolicy,
  hashPassword,
  loadCommonPasswords,
  verifyPassword,
} from '../src/modules/auth/password.ts';

const identity = { email: 'admin@dev.example', name: 'Dev Admin' };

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
    const wrongStarted = performance.now();
    assert.equal(await verifyPassword(hashed, 'wrong-password-1'), false);
    const wrongMs = performance.now() - wrongStarted;
    const missingStarted = performance.now();
    assert.equal(await verifyPassword(undefined, 'wrong-password-1'), false);
    const missingMs = performance.now() - missingStarted;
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
