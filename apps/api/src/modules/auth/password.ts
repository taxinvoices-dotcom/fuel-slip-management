import { argon2id, hash } from 'argon2';

/**
 * WHY: the dev seed and sign-in have to store one hash. A hasher that lives only in the
 * script would make the printed password fail at login. Argon2id with 19 MiB, two passes
 * and one lane is the cost sign-in uses. A cheaper hash is the one a stolen database gets
 * cracked with, and a different cost would make hashes written now fail verify later.
 */
export const PASSWORD_HASH_OPTIONS = {
  type: argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * WHY: callers pass a plain password and store only the encoded hash. Argon2 draws its own
 * salt, so two hashes of one password differ, and the database never holds the password.
 */
export async function hashPassword(password: string): Promise<string> {
  return hash(password, PASSWORD_HASH_OPTIONS);
}
