import { isIP } from 'node:net';
import { loginRequestSchema, type UserRole } from '@fsms/shared';
import type { Request, RequestHandler, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Pool } from 'pg';
import { z } from 'zod';
import { errorBody } from '../../lib/errors.ts';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './password.ts';
import { establishLoginSession } from './session.ts';
import { retryAfterSeconds } from './lockout.ts';
import {
  INVALID_LOGIN_MESSAGE,
  findUserByEmail,
  findUserById,
  isLoginLocked,
  recordFailedLogin,
  recordPasswordChange,
  recordSuccessfulLogin,
  toAuthProfile,
  type AuditTrail,
  type AuthUser,
} from './account.ts';

export const LOGIN_ATTEMPTS_PER_IP = 20;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const USER_AGENT_MAX = 300;

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(200),
    newPassword: z.string().min(1).max(200),
  })
  .strict();

const policyMessage: Record<string, string> = {
  TOO_SHORT: 'Password must be at least 10 characters.',
  COMMON_PASSWORD: 'Password is too common.',
  CONTAINS_IDENTITY: 'Password must not contain your email or name.',
};

export type AuthRouterDeps = {
  db: Pool;
  now?: () => Date;
};

function requestId(res: Response): string {
  const id = res.locals.requestId;
  return typeof id === 'string' ? id : 'unknown';
}

/**
 * WHY: a forged forwarding header must not be stored as an inet address. A bad value would
 * make the audit insert fail for a real account and return 500, while an unknown email would
 * still return 401. That status difference would reveal which addresses are registered.
 * An IPv4-mapped address is stored as the IPv4 form so the row matches the client address.
 */
function auditIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const normalized = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  if (isIP(normalized) === 0) {
    return null;
  }
  return normalized;
}

function auditTrail(req: Request, res: Response): AuditTrail {
  const agent = req.get('user-agent');
  return {
    ip: auditIp(req.ip),
    userAgent: agent === undefined ? null : agent.slice(0, USER_AGENT_MAX),
    requestId: requestId(res),
  };
}

function sendInvalid(res: Response, status: 401 | 429, retryAfter?: number): void {
  if (retryAfter !== undefined) {
    res.set('Retry-After', String(retryAfter));
  }
  res.status(status).json(errorBody('INVALID_CREDENTIALS', INVALID_LOGIN_MESSAGE, requestId(res)));
}

/**
 * WHY: twenty tries in fifteen minutes from one address is a second gate in front of the
 * per-account lock. The account counter still works when the requests come from many
 * addresses. This limit is only on login. A driver reading slips must not be cut off by it.
 * The library rejects a trust-proxy value of true, because that lets a client pick any
 * address. This app trusts one load-balancer hop, and Express has already turned that hop
 * into req.ip.
 */
function loginRateLimit(): RequestHandler {
  return rateLimit({
    windowMs: LOGIN_WINDOW_MS,
    limit: LOGIN_ATTEMPTS_PER_IP,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (_req, res) => {
      res
        .status(429)
        .json(errorBody('RATE_LIMITED', 'Too many attempts. Try again later.', requestId(res)));
    },
  });
}

async function rejectWithoutCheckingPassword(password: string, res: Response): Promise<void> {
  await verifyPassword(undefined, password);
  sendInvalid(res, 401);
}

function sessionAccount(req: Request): { id: string; role: UserRole } | null {
  const user = req.session.user;
  if (!user) {
    return null;
  }
  return { id: user.id, role: user.role };
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const db = deps.db;
  const now = deps.now ?? (() => new Date());
  const router = createRouter();

  router.post('/login', loginRateLimit(), (req, res, next) => {
    // WHY: the body is checked before any hash. A password longer than 200 characters is
    // rejected here so it cannot be fed into Argon2. The error text does not repeat the
    // address or the password.
    const parsed = loginRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'Email or password is not valid.', requestId(res)));
      return;
    }

    const { email, password } = parsed.data;
    const clock = now();
    // WHY: the lookup is case-insensitive. A missing, inactive, or locked account still pays
    // for one Argon2 verify, so the response time matches a wrong password.
    findUserByEmail(db, email)
      .then(async (user) => {
        if (!user || !user.isActive) {
          await rejectWithoutCheckingPassword(password, res);
          return;
        }
        if (isLoginLocked(user, clock)) {
          await verifyPassword(undefined, password);
          const lockedUntil = user.lockedUntil;
          sendInvalid(res, 429, lockedUntil === null ? 1 : retryAfterSeconds(lockedUntil, clock));
          return;
        }

        const matches = await verifyPassword(user.passwordHash, password);
        if (!matches) {
          // WHY: the new total is written on the user row. At 5, 10, and every later block
          // of 5 the row also stores when the lock ends. The audit row records the address
          // and the browser, and never the password.
          await recordFailedLogin(db, user, clock, auditTrail(req, res));
          sendInvalid(res, 401);
          return;
        }

        // WHY: the failure counter is cleared before the new session id is issued. The id
        // changes before the user id is stored, so a cookie from before sign-in cannot be
        // reused. The second factor is not done yet, so the session says so.
        await recordSuccessfulLogin(db, user, auditTrail(req, res));
        await establishLoginSession(
          req,
          { id: user.id, role: user.role, mfaVerified: false },
          clock.getTime(),
        );
        res.status(200).json(toAuthProfile(user));
      })
      .catch(next);
  });

  router.post('/logout', (req, res, next) => {
    // WHY: destroying the row ends the session even if the browser keeps the cookie. A later
    // request finds nothing to load.
    req.session.destroy((error) => {
      if (error) {
        next(error);
        return;
      }
      res.status(204).end();
    });
  });

  router.get('/me', (req, res, next) => {
    const account = sessionAccount(req);
    if (!account) {
      res.status(401).json(errorBody('UNAUTHENTICATED', 'Sign in again.', requestId(res)));
      return;
    }
    // WHY: the name, the role, and the password-change flag are read from the database. A
    // copy kept only in the session would stay stale after a password change.
    findUserById(db, account.id)
      .then((user) => {
        if (!user || !user.isActive) {
          res.status(401).json(errorBody('UNAUTHENTICATED', 'Sign in again.', requestId(res)));
          return;
        }
        res.status(200).json(toAuthProfile(user));
      })
      .catch(next);
  });

  router.post('/change-password', (req, res, next) => {
    const account = sessionAccount(req);
    if (!account) {
      res.status(401).json(errorBody('UNAUTHENTICATED', 'Sign in again.', requestId(res)));
      return;
    }
    // WHY: both passwords are capped at 200 characters before either one is hashed. A huge
    // new password would spend the same Argon2 time as a login.
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'Current and new password are not valid.', requestId(res)));
      return;
    }

    const { currentPassword, newPassword } = parsed.data;
    findUserById(db, account.id)
      .then(async (user) => {
        if (!user || !user.isActive) {
          res.status(401).json(errorBody('UNAUTHENTICATED', 'Sign in again.', requestId(res)));
          return;
        }
        const currentMatches = await verifyPassword(user.passwordHash, currentPassword);
        if (!currentMatches) {
          res
            .status(401)
            .json(
              errorBody('INVALID_CREDENTIALS', 'Current password is incorrect.', requestId(res)),
            );
          return;
        }
        const failure = checkPasswordPolicy(newPassword, { email: user.email, name: user.name });
        if (failure) {
          res
            .status(400)
            .json(
              errorBody(
                failure,
                policyMessage[failure] ?? 'Password is not allowed.',
                requestId(res),
              ),
            );
          return;
        }
        const newHash = await hashPassword(newPassword);
        const keepSessionId = req.sessionID;
        await recordPasswordChange(db, user, newHash, keepSessionId, auditTrail(req, res));
        const updated = refreshed(user);
        res.status(200).json(toAuthProfile(updated));
      })
      .catch(next);
  });

  return router;
}

function refreshed(user: AuthUser): AuthUser {
  return { ...user, mustChangePassword: false, failedAttempts: 0, lockedUntil: null };
}
