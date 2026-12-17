import type { UserRole } from '@fsms/shared';

const REGISTRATION_MAX = 32;

export type RemovalBlock = 'SELF' | 'LAST_ADMIN';

/**
 * WHY: disabling or demoting the only active admin would leave nobody who can turn access
 * back on. That check comes before the self check, so the sole admin hears that they are
 * the last one. When another active admin exists, the same person still cannot remove
 * their own admin role, because a shared login is the failure this screen exists to stop.
 * A driver, or an admin who is already inactive, is not an admin who is being removed.
 */
export function blockAdminRemoval(input: {
  actorId: string;
  targetId: string;
  targetRole: UserRole;
  targetIsActive: boolean;
  otherActiveAdminCount: number;
}): RemovalBlock | null {
  if (input.targetRole !== 'admin' || !input.targetIsActive) {
    return null;
  }
  if (input.otherActiveAdminCount === 0) {
    return 'LAST_ADMIN';
  }
  if (input.actorId === input.targetId) {
    return 'SELF';
  }
  return null;
}

/**
 * WHY: the database trigger stores plates in one form. Doing the same here means the
 * duplicate message names the plate the person typed, instead of a constraint error after
 * "CA 123" and "ca123" have already become the same row.
 */
export function canonicalRegistration(value: string): string {
  return value
    .toUpperCase()
    .replace(/\s+/g, '')
    .slice(0, REGISTRATION_MAX + 1);
}

export function registrationIsValid(value: string): boolean {
  return (
    value.length > 0 && value.length <= REGISTRATION_MAX && value === canonicalRegistration(value)
  );
}

/**
 * WHY: a search of "%" would otherwise match every row, and "_" would match one character.
 * Escaping those two, and the escape character itself, makes the typed text a literal.
 */
export function likePattern(raw: string): string {
  const escaped = raw.replace(/[\\%_]/g, (character) => `\\${character}`);
  return `%${escaped}%`;
}

export function encodeRegistrationCursor(registration: string): string {
  return Buffer.from(registration, 'utf8').toString('base64url');
}

/**
 * WHY: the cursor is the last plate already shown. A value that is not a canonical plate
 * is rejected, so a crafted cursor cannot change the filter into a different expression.
 */
export function decodeRegistrationCursor(cursor: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 80) {
    return null;
  }
  const value = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!registrationIsValid(value)) {
    return null;
  }
  return value;
}
