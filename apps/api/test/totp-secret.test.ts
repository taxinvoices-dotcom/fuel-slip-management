import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decryptTotpSecret, encryptTotpSecret } from '../src/modules/auth/totp-secret.ts';

const key = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');

describe('totp secret encryption', () => {
  it('round-trips the secret and does not store it in plaintext', () => {
    const secret = 'JBSWY3DPEHPK3PXP';
    const stored = encryptTotpSecret(secret, key);
    assert.equal(stored.includes(secret), false);
    assert.equal(decryptTotpSecret(stored, key), secret);
    const again = encryptTotpSecret(secret, key);
    assert.notEqual(stored, again);
  });

  it('rejects a secret encrypted with a different key', () => {
    const stored = encryptTotpSecret('JBSWY3DPEHPK3PXP', key);
    const other = Buffer.alloc(32, 9);
    assert.throws(() => decryptTotpSecret(stored, other));
  });
});
