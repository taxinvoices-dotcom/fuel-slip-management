import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { verify } from 'argon2';
import { hashPassword } from '../src/modules/auth/password.ts';

describe('password hash', () => {
  it('stores an Argon2id hash at the sign-in cost', async () => {
    const password = 'dev-fuel-slip';
    const hash = await hashPassword(password);
    assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    assert.equal(await verify(hash, password), true);
    assert.equal(await verify(hash, 'another-password'), false);
    const again = await hashPassword(password);
    assert.notEqual(hash, again);
  });
});
