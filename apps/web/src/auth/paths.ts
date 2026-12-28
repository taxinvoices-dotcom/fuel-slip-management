import { authProfileSchema, type UserRole } from '@fsms/shared';
import type { AuthUser } from './types.ts';

/**
 * WHY: finance and admin see every slip, so their idle window is thirty minutes.
 * The warning opens two minutes before that, matching STAFF_SESSION_IDLE_MS.
 */
export const STAFF_IDLE_MS = 30 * 60 * 1000;
export const STAFF_IDLE_WARNING_MS = STAFF_IDLE_MS - 2 * 60 * 1000;

export function homeForRole(role: UserRole): string {
  if (role === 'driver') {
    return '/submit';
  }
  if (role === 'finance') {
    return '/finance';
  }
  return '/admin/users';
}

/**
 * WHY: a next value that starts with // or names a host would send the driver to
 * another site after sign-in. Only a path on this app is accepted.
 */
export function safeNextPath(value: string | null | undefined): string | undefined {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('://')) {
    return undefined;
  }
  return value;
}

export function afterAuthPath(user: AuthUser, mfaVerified: boolean, next?: string): string {
  if (user.mustChangePassword) {
    return '/change-password';
  }
  if (user.mfaRequired && !user.mfaEnrolled) {
    return '/mfa/setup';
  }
  if (user.mfaRequired && !mfaVerified) {
    return '/mfa/challenge';
  }
  return safeNextPath(next) ?? homeForRole(user.role);
}

export function lockMessage(retryAfterSeconds: number | undefined): string {
  const seconds = retryAfterSeconds === undefined || retryAfterSeconds < 1 ? 60 : retryAfterSeconds;
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return minutes === 1
    ? 'This account is locked. Try again in 1 minute.'
    : `This account is locked. Try again in ${minutes} minutes.`;
}

/**
 * WHY: the profile schema lives in the shared package, which is also what OpenAPI is built
 * from. Parsing here means a screen cannot treat a partial JSON object as a signed-in user.
 */
export function readAuthUser(body: unknown): AuthUser | null {
  const parsed = authProfileSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
