import { ApiError, apiRequest } from '../lib/api.ts';
import { readAuthUser } from './paths.ts';
import type { AuthUser } from './types.ts';

let setupResult: Promise<{ qrCode: string; secret: string }> | undefined;

/**
 * WHY: a later visit to setup must ask the server again. The previous QR is no longer
 * the secret stored on the user row after enrolment or sign-out.
 */
export function clearMfaSetup(): void {
  setupResult = undefined;
}

async function readJson(response: Response): Promise<unknown> {
  return response.json() as Promise<unknown>;
}

function jsonBody(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/**
 * WHY: /api/auth/me is in front of the authenticator check, so it still answers after
 * the password and before the code. A 401 here means nobody is signed in.
 */
export async function fetchMe(): Promise<AuthUser | null> {
  try {
    const user = readAuthUser(await readJson(await apiRequest('/api/auth/me')));
    return user;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

/**
 * WHY: /api/vehicles/active sits behind the authenticator check. A 403 tells the
 * screen whether this session still needs enrolment or a code. The plate list itself
 * is unused here.
 */
export async function fetchMfaVerified(user: AuthUser): Promise<boolean> {
  if (!user.mfaRequired) {
    return true;
  }
  try {
    await apiRequest('/api/vehicles/active');
    return true;
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.code === 'MFA_CHALLENGE_REQUIRED' || error.code === 'MFA_ENROLMENT_REQUIRED')
    ) {
      return false;
    }
    throw error;
  }
}

export async function loginRequest(email: string, password: string): Promise<AuthUser> {
  const user = readAuthUser(
    await readJson(await apiRequest('/api/auth/login', jsonBody({ email, password }))),
  );
  if (!user) {
    throw new Error('The sign-in response was incomplete.');
  }
  return user;
}

export async function logoutRequest(): Promise<void> {
  clearMfaSetup();
  await apiRequest('/api/auth/logout', jsonBody({}));
}

export async function changePasswordRequest(
  currentPassword: string,
  newPassword: string,
): Promise<AuthUser> {
  const user = readAuthUser(
    await readJson(
      await apiRequest('/api/auth/change-password', jsonBody({ currentPassword, newPassword })),
    ),
  );
  if (!user) {
    throw new Error('The password response was incomplete.');
  }
  return user;
}

async function requestMfaSetup(): Promise<{ qrCode: string; secret: string }> {
  const body = (await readJson(await apiRequest('/api/auth/mfa/setup', jsonBody({})))) as {
    qrCode?: unknown;
    otpauthUrl?: unknown;
  };
  if (typeof body.qrCode !== 'string' || typeof body.otpauthUrl !== 'string') {
    throw new Error('The authenticator setup response was incomplete.');
  }
  const secret = new URL(body.otpauthUrl).searchParams.get('secret');
  if (!secret) {
    throw new Error('The authenticator secret was missing.');
  }
  return { qrCode: body.qrCode, secret };
}

/**
 * WHY: React StrictMode mounts the setup page twice. A second POST would replace the
 * secret already drawn on the QR, and the typed code would then fail.
 */
export async function startMfaSetup(): Promise<{ qrCode: string; secret: string }> {
  if (!setupResult) {
    setupResult = requestMfaSetup().catch((error: unknown) => {
      setupResult = undefined;
      throw error;
    });
  }
  return setupResult;
}

export async function verifyMfaSetup(code: string): Promise<string[]> {
  const body = (await readJson(await apiRequest('/api/auth/mfa/verify', jsonBody({ code })))) as {
    backupCodes?: unknown;
  };
  if (
    !Array.isArray(body.backupCodes) ||
    body.backupCodes.some((item) => typeof item !== 'string')
  ) {
    throw new Error('The backup codes were missing.');
  }
  clearMfaSetup();
  return body.backupCodes;
}

export async function challengeMfa(input: { code?: string; backupCode?: string }): Promise<void> {
  await apiRequest('/api/auth/mfa/challenge', jsonBody(input));
}
