import { randomInt } from 'node:crypto';
import { checkPasswordPolicy } from '../auth/password.ts';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const LENGTH = 20;

/**
 * WHY: the admin sees this password once and it is never stored or written to the audit
 * log. Twenty characters from a set without look-alike letters will not be on the common
 * list. The policy still runs, so a draw that contains the person's name or email is
 * thrown away instead of being handed out.
 */
export function generateOneTimePassword(identity: { email: string; name: string }): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let password = '';
    for (let index = 0; index < LENGTH; index += 1) {
      const character = ALPHABET[randomInt(ALPHABET.length)];
      password += character ?? 'A';
    }
    if (checkPasswordPolicy(password, identity) === null) {
      return password;
    }
  }
  throw new Error('could not generate a one-time password');
}
