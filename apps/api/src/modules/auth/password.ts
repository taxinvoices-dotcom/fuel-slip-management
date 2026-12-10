import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argon2id, hash, verify } from 'argon2';

/**
 * WHY: the dev seed and sign-in have to store one hash. A hasher that lives only in the
 * script would make the printed password fail at login. A cheaper hash is the one a stolen
 * database gets cracked with, and a different cost would make hashes written now fail later.
 */
export const PASSWORD_HASH_OPTIONS = {
  // WHY: Argon2id resists a GPU cluster and a timing side channel.
  // Argon2d or Argon2i alone covers only one of those.
  type: argon2id,
  // WHY: 19456 KiB is 19 MiB, the OWASP minimum.
  // Less memory lets an attacker guess many passwords at once.
  memoryCost: 19_456,
  // WHY: two passes keep a login to a short wait and still make a stolen hash slow to search.
  timeCost: 2,
  // WHY: one lane matches the OWASP setting.
  // More lanes would lower the cost on a machine with spare cores.
  parallelism: 1,
} as const;

/**
 * WHY: an unknown email must take as long as a wrong password. This hash was built with the
 * same Argon2id cost, so verify does the same work. Returning early would tell the caller
 * which addresses are registered.
 */
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$xy/bhJHBQBX2fJFBr2tnyA$Zg9BFP/RVIsQWOqg3Go4vEti3lbCwWrwTM/ZZZOGwHw';

const MIN_PASSWORD_LENGTH = 10;
const MIN_IDENTITY_PART = 4;

/**
 * WHY: callers pass a plain password and store only the encoded hash. Argon2 draws its own
 * salt, so two hashes of one password differ, and the database never holds the password.
 */
export async function hashPassword(password: string): Promise<string> {
  return hash(password, PASSWORD_HASH_OPTIONS);
}

/**
 * WHY: verify always runs Argon2, including when no user row exists. The dummy hash stands
 * in for a missing account so the response time does not reveal the address. A match against
 * the dummy still returns false, because that hash is not a person's password.
 */
export async function verifyPassword(
  storedHash: string | undefined,
  password: string,
): Promise<boolean> {
  const hashToCheck = storedHash ?? DUMMY_PASSWORD_HASH;
  const matches = await verify(hashToCheck, password);
  return storedHash !== undefined && matches;
}

export type PasswordPolicyFailure = 'TOO_SHORT' | 'COMMON_PASSWORD' | 'CONTAINS_IDENTITY';

let commonPasswords: Set<string> | undefined;

/**
 * WHY: the list is read once. Loading ten thousand lines on every signup would repeat the
 * same disk read, and a missing file must fail at startup rather than accept every password.
 */
export function loadCommonPasswords(): Set<string> {
  if (commonPasswords) {
    return commonPasswords;
  }
  const filePath = resolve(dirname(fileURLToPath(import.meta.url)), 'common-passwords.txt');
  const words = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
  commonPasswords = new Set(words);
  return commonPasswords;
}

/**
 * WHY: a name like "Ed" or an email local part of one letter would forbid ordinary words
 * that happen to contain those letters. The full email and the full name are still checked.
 */
function identityNeedles(email: string, name: string): string[] {
  const needles = new Set<string>();
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedName = name.trim().toLowerCase();
  if (normalizedEmail.length >= MIN_IDENTITY_PART) {
    needles.add(normalizedEmail);
  }
  const localPart = normalizedEmail.split('@')[0];
  if (localPart !== undefined && localPart.length >= MIN_IDENTITY_PART) {
    needles.add(localPart);
  }
  if (normalizedName.length >= MIN_IDENTITY_PART) {
    needles.add(normalizedName);
  }
  for (const part of normalizedName.split(/\s+/)) {
    if (part.length >= MIN_IDENTITY_PART) {
      needles.add(part);
    }
  }
  return [...needles];
}

/**
 * WHY: length and a blocklist stop the passwords attackers already guess. Forcing symbols
 * pushes people onto patterns that are still on that list. The email and name checks stop
 * a password that is only the person's own address with a digit on the end.
 */
export function checkPasswordPolicy(
  password: string,
  identity: { email: string; name: string },
): PasswordPolicyFailure | null {
  const normalized = password.trim().toLowerCase();
  if (password.trim().length < MIN_PASSWORD_LENGTH) {
    return 'TOO_SHORT';
  }
  if (loadCommonPasswords().has(normalized)) {
    return 'COMMON_PASSWORD';
  }
  for (const needle of identityNeedles(identity.email, identity.name)) {
    if (normalized.includes(needle)) {
      return 'CONTAINS_IDENTITY';
    }
  }
  return null;
}
