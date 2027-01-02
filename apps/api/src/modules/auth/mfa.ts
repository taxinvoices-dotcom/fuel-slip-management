import { randomBytes } from 'node:crypto';
import type { UserRole } from '@fsms/shared';
import type { Request, RequestHandler, Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { generateSecret, generateURI, verify } from 'otplib';
import type { Pool } from 'pg';
import { toDataURL } from 'qrcode';
import { z } from 'zod';
import { withTransaction } from '../../db/tx.ts';
import { errorBody } from '../../lib/errors.ts';
import { jsonBodyIsEmpty } from '../../lib/input.ts';
import { route } from '../../middleware/authz.ts';
import { auditRequestFromTrail, record } from '../audit/record.ts';
import { auditFromRequest, requestId } from './audit-request.ts';
import {
  clearFailedAttempts,
  findUserById,
  isLoginLocked,
  recordFailedLogin,
  type AuthUser,
} from './account.ts';
import { retryAfterSeconds } from './lockout.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { clearSessionReadCache } from './session.ts';
import { decryptTotpSecret, encryptTotpSecret } from './totp-secret.ts';

const ISSUER = 'Fuel Slips';
const BACKUP_CODE_COUNT = 10;
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STEP_WINDOW_SECONDS = 30;
const CODE_MESSAGE = 'Code is incorrect. Check the code and try again.';

export const MFA_CHALLENGE_LIMIT = 5;
export const MFA_CHALLENGE_WINDOW_MS = 5 * 60 * 1000;

const verifySchema = z
  .object({
    code: z.string().regex(/^\d{6}$/),
  })
  .strict();

const challengeSchema = z
  .object({
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    backupCode: z.string().trim().min(8).max(32).optional(),
  })
  .strict();

const resetSchema = z
  .object({
    userId: z.string().uuid(),
  })
  .strict();

export type MfaRouterDeps = {
  db: Pool;
  totpKey: Buffer;
  now: () => Date;
};

type TotpCheck = { ok: true; timeStep: number } | { ok: false; reused: boolean };

type MfaState = {
  secretEnc: string | null;
  enabled: boolean;
  lastStep: number | null;
};

function isStaff(role: UserRole): boolean {
  return role === 'finance' || role === 'admin';
}

function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  retryAfter?: number,
): void {
  if (retryAfter !== undefined) {
    res.set('Retry-After', String(retryAfter));
  }
  res.status(status).json(errorBody(code, message, requestId(res)));
}

function rejectLocked(res: Response, user: AuthUser, now: Date): void {
  const lockedUntil = user.lockedUntil;
  sendError(
    res,
    429,
    'INVALID_CREDENTIALS',
    CODE_MESSAGE,
    lockedUntil === null ? 1 : retryAfterSeconds(lockedUntil, now),
  );
}

/**
 * WHY: one step is 30 seconds. Accepting the step on either side covers a phone clock that
 * is a few seconds off. A wider window would still accept a code an attacker copied a minute
 * ago. afterTimeStep rejects a code whose step is the one already stored, because that code
 * stays valid until the step ends.
 */
async function checkTotp(
  secret: string,
  token: string,
  lastStep: number | null,
): Promise<TotpCheck> {
  const checked = await verify({
    secret,
    token,
    epochTolerance: STEP_WINDOW_SECONDS,
    ...(lastStep === null ? {} : { afterTimeStep: lastStep }),
  });
  if (checked.valid && 'timeStep' in checked) {
    return { ok: true, timeStep: checked.timeStep };
  }
  if (lastStep !== null) {
    const open = await verify({ secret, token, epochTolerance: STEP_WINDOW_SECONDS });
    if (open.valid) {
      return { ok: false, reused: true };
    }
  }
  return { ok: false, reused: false };
}

/**
 * WHY: the secret is read only when a code is checked. Keeping it off the user row that
 * login already loads means a profile response cannot include the ciphertext by accident.
 */
async function loadMfaState(db: Pool, userId: string): Promise<MfaState | null> {
  const result = await db.query<{
    totp_secret_enc: string | null;
    totp_enabled: boolean;
    totp_last_step: string | number | null;
  }>(`SELECT totp_secret_enc, totp_enabled, totp_last_step FROM users WHERE id = $1`, [userId]);
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  const rawStep = row.totp_last_step;
  const lastStep = rawStep === null || rawStep === undefined ? null : Number(rawStep);
  return {
    secretEnc: row.totp_secret_enc,
    enabled: row.totp_enabled,
    lastStep: lastStep !== null && Number.isFinite(lastStep) ? lastStep : null,
  };
}

/**
 * WHY: the plain codes are returned once. The hashes are written in the same transaction as
 * the flag that turns the second factor on, so a crash cannot enable the factor with no
 * backup codes, and cannot store codes for a factor that stayed off.
 */
async function enableTotp(
  db: Pool,
  userId: string,
  timeStep: number,
  codeHashes: readonly string[],
): Promise<boolean> {
  return withTransaction(db, async (client) => {
    const updated = await client.query(
      `UPDATE users
       SET totp_enabled = true, totp_last_step = $2, failed_attempts = 0, locked_until = NULL
       WHERE id = $1 AND totp_enabled = false
       RETURNING id`,
      [userId, timeStep],
    );
    if (updated.rowCount === 0) {
      return false;
    }
    await client.query(
      `UPDATE mfa_backup_code SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    for (const codeHash of codeHashes) {
      await client.query(`INSERT INTO mfa_backup_code (user_id, code_hash) VALUES ($1, $2)`, [
        userId,
        codeHash,
      ]);
    }
    return true;
  });
}

/**
 * WHY: two requests can both see an older step and both accept the same code. The update
 * moves the step only forward. The loser changes no row, so it does not clear the failure
 * count the first request already cleared, and the caller treats the code as reused.
 */
async function rememberTotpStep(db: Pool, userId: string, timeStep: number): Promise<boolean> {
  const result = await db.query(
    `UPDATE users
     SET totp_last_step = $2, failed_attempts = 0, locked_until = NULL
     WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)`,
    [userId, timeStep],
  );
  return (result.rowCount ?? 0) === 1;
}

/**
 * WHY: every unused hash is checked, including after one matches. Stopping at the match would
 * make a correct code return faster and tell an attacker which of the ten codes it was.
 * An empty list still runs one verify so "no codes left" is not faster than a wrong code.
 */
async function matchBackupCode(
  db: Pool,
  userId: string,
  backupCode: string,
): Promise<string | null> {
  const result = await db.query<{ id: string; code_hash: string }>(
    `SELECT id, code_hash FROM mfa_backup_code WHERE user_id = $1 AND used_at IS NULL ORDER BY id`,
    [userId],
  );
  if (result.rows.length === 0) {
    await verifyPassword(undefined, backupCode);
    return null;
  }
  let matchedId: string | null = null;
  for (const row of result.rows) {
    const matches = await verifyPassword(row.code_hash, backupCode);
    if (matches) {
      matchedId = row.id;
    }
  }
  return matchedId;
}

async function burnBackupCode(db: Pool, codeId: string): Promise<boolean> {
  const result = await db.query(
    `UPDATE mfa_backup_code SET used_at = now() WHERE id = $1 AND used_at IS NULL`,
    [codeId],
  );
  return result.rowCount === 1;
}

function newBackupCode(): string {
  const bytes = randomBytes(BACKUP_CODE_COUNT);
  let code = '';
  for (const byte of bytes) {
    code += BACKUP_ALPHABET[byte % BACKUP_ALPHABET.length] ?? '';
  }
  return code;
}

async function issueBackupCodes(): Promise<{ codes: string[]; hashes: string[] }> {
  const codes: string[] = [];
  const hashes: string[] = [];
  for (let index = 0; index < BACKUP_CODE_COUNT; index += 1) {
    const code = newBackupCode();
    codes.push(code);
    hashes.push(await hashPassword(code));
  }
  return { codes, hashes };
}

function markSessionVerified(req: Request): void {
  const current = req.session.user;
  if (!current) {
    return;
  }
  req.session.user = { ...current, mfaVerified: true };
}

async function requireUser(
  db: Pool,
  req: Request,
  res: Response,
  now: Date,
): Promise<AuthUser | null> {
  const account = req.session.user;
  if (!account) {
    sendError(res, 401, 'UNAUTHENTICATED', 'Sign in again.');
    return null;
  }
  const user = await findUserById(db, account.id);
  if (!user || !user.isActive) {
    sendError(res, 401, 'UNAUTHENTICATED', 'Sign in again.');
    return null;
  }
  if (isLoginLocked(user, now)) {
    rejectLocked(res, user, now);
    return null;
  }
  return user;
}

/**
 * WHY: five guesses in five minutes is counted on the session, not the address. A finance
 * user on a shared office address must not lock their colleagues out of the code form.
 * The library's address check is turned off because this key is the session id.
 */
function challengeRateLimit(): RequestHandler {
  return rateLimit({
    windowMs: MFA_CHALLENGE_WINDOW_MS,
    limit: MFA_CHALLENGE_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false, keyGeneratorIpFallback: false },
    keyGenerator: (req) => req.sessionID || 'none',
    handler: (_req, res) => {
      sendError(res, 429, 'RATE_LIMITED', 'Too many attempts. Try again later.');
    },
  });
}

/**
 * WHY: finance and admin see every slip, so a session that has only a password is not enough.
 * Auth routes stay in front of this middleware so enrolment itself is still reachable.
 * A driver is not asked to enrol. A signed-out request falls through so the route can return
 * 401. An enrolled user who has not entered a code this session is told to challenge, which
 * is a different step from a user who has not enrolled yet.
 */
export function requireMfa(db: Pool): RequestHandler {
  return (req, res, next) => {
    // WHY: the challenge page is a script and a stylesheet. Those files are not API calls.
    // Blocking them leaves a finance user on a blank error after the password step, and the
    // code box never appears. The API routes behind this check still refuse the session.
    if (!req.path.startsWith('/api')) {
      next();
      return;
    }
    const account = req.session.user;
    if (!account || !isStaff(account.role) || account.mfaVerified) {
      next();
      return;
    }
    findUserById(db, account.id)
      .then((user) => {
        if (!user || !user.isActive) {
          sendError(res, 401, 'UNAUTHENTICATED', 'Sign in again.');
          return;
        }
        if (!user.totpEnabled) {
          sendError(
            res,
            403,
            'MFA_ENROLMENT_REQUIRED',
            'Enrol an authenticator before continuing.',
          );
          return;
        }
        sendError(res, 403, 'MFA_CHALLENGE_REQUIRED', 'Enter the authenticator code to continue.');
      })
      .catch(next);
  };
}

export function mountMfaRoutes(router: Router, deps: MfaRouterDeps): void {
  const { db, totpKey, now } = deps;

  route(router, 'post', '/mfa/setup', { roles: ['finance', 'admin'] }, db, (req, res, next) => {
    if (!jsonBodyIsEmpty(req.body)) {
      sendError(res, 400, 'VALIDATION', 'The request is not valid.');
      return;
    }
    const clock = now();
    requireUser(db, req, res, clock)
      .then(async (user) => {
        if (!user) {
          return;
        }
        if (!isStaff(user.role)) {
          sendError(res, 403, 'FORBIDDEN', 'Only finance and admin can enrol an authenticator.');
          return;
        }
        if (user.totpEnabled) {
          sendError(res, 409, 'MFA_ALREADY_ENROLLED', 'An authenticator is already enrolled.');
          return;
        }
        // WHY: the secret is created here and the QR is drawn here. An authenticator app
        // then scans the image. A third-party QR site would see the secret.
        const secret = generateSecret();
        const stored = encryptTotpSecret(secret, totpKey);
        const saved = await db.query(
          `UPDATE users
           SET totp_secret_enc = $2, totp_enabled = false, totp_last_step = NULL
           WHERE id = $1 AND totp_enabled = false`,
          [user.id, stored],
        );
        if (saved.rowCount === 0) {
          sendError(res, 409, 'MFA_ALREADY_ENROLLED', 'An authenticator is already enrolled.');
          return;
        }
        const otpauthUrl = generateURI({ issuer: ISSUER, label: user.email, secret });
        const qrCode = await toDataURL(otpauthUrl);
        res.status(200).json({ otpauthUrl, qrCode });
      })
      .catch(next);
  });

  route(router, 'post', '/mfa/verify', { roles: ['finance', 'admin'] }, db, (req, res, next) => {
    const clock = now();
    requireUser(db, req, res, clock)
      .then(async (user) => {
        if (!user) {
          return;
        }
        if (!isStaff(user.role)) {
          sendError(res, 403, 'FORBIDDEN', 'Only finance and admin can enrol an authenticator.');
          return;
        }
        const parsed = verifySchema.safeParse(req.body);
        if (!parsed.success) {
          sendError(res, 400, 'VALIDATION', 'Code is not valid.');
          return;
        }
        const state = await loadMfaState(db, user.id);
        if (!state?.secretEnc) {
          sendError(res, 400, 'MFA_SETUP_REQUIRED', 'Start authenticator setup first.');
          return;
        }
        const secret = decryptTotpSecret(state.secretEnc, totpKey);
        const checked = await checkTotp(secret, parsed.data.code, state.lastStep);
        if (!checked.ok) {
          if (checked.reused) {
            sendError(res, 401, 'CODE_REUSED', 'That code was already used.');
            return;
          }
          await recordFailedLogin(db, user, clock, auditFromRequest(req, res), 'mfa_failed');
          sendError(res, 401, 'INVALID_CREDENTIALS', CODE_MESSAGE);
          return;
        }
        if (!state.enabled) {
          const issued = await issueBackupCodes();
          const enabled = await enableTotp(db, user.id, checked.timeStep, issued.hashes);
          markSessionVerified(req);
          res.status(200).json({ backupCodes: enabled ? issued.codes : [] });
          return;
        }
        const remembered = await rememberTotpStep(db, user.id, checked.timeStep);
        if (!remembered) {
          sendError(res, 401, 'CODE_REUSED', 'That code was already used.');
          return;
        }
        markSessionVerified(req);
        res.status(200).json({ backupCodes: [] });
      })
      .catch(next);
  });

  route(
    router,
    'post',
    '/mfa/challenge',
    { roles: ['finance', 'admin'] },
    db,
    challengeRateLimit(),
    (req, res, next) => {
      const clock = now();
      requireUser(db, req, res, clock)
        .then(async (user) => {
          if (!user) {
            return;
          }
          if (!isStaff(user.role)) {
            sendError(res, 403, 'FORBIDDEN', 'Only finance and admin can enrol an authenticator.');
            return;
          }
          const parsed = challengeSchema.safeParse(req.body);
          const code = parsed.success ? parsed.data.code : undefined;
          const backupCode = parsed.success ? parsed.data.backupCode : undefined;
          if (!parsed.success || (code === undefined) === (backupCode === undefined)) {
            sendError(res, 400, 'VALIDATION', 'Send one authenticator code or one backup code.');
            return;
          }
          const state = await loadMfaState(db, user.id);
          if (!state?.enabled || !state.secretEnc) {
            sendError(
              res,
              403,
              'MFA_ENROLMENT_REQUIRED',
              'Enrol an authenticator before continuing.',
            );
            return;
          }
          if (code !== undefined) {
            const secret = decryptTotpSecret(state.secretEnc, totpKey);
            const checked = await checkTotp(secret, code, state.lastStep);
            if (!checked.ok) {
              if (checked.reused) {
                sendError(res, 401, 'CODE_REUSED', 'That code was already used.');
                return;
              }
              await recordFailedLogin(db, user, clock, auditFromRequest(req, res), 'mfa_failed');
              sendError(res, 401, 'INVALID_CREDENTIALS', CODE_MESSAGE);
              return;
            }
            const remembered = await rememberTotpStep(db, user.id, checked.timeStep);
            if (!remembered) {
              sendError(res, 401, 'CODE_REUSED', 'That code was already used.');
              return;
            }
            markSessionVerified(req);
            res.status(200).json({ ok: true });
            return;
          }
          const matchedId = await matchBackupCode(db, user.id, backupCode ?? '');
          if (!matchedId || !(await burnBackupCode(db, matchedId))) {
            await recordFailedLogin(db, user, clock, auditFromRequest(req, res), 'mfa_failed');
            sendError(res, 401, 'INVALID_CREDENTIALS', CODE_MESSAGE);
            return;
          }
          await clearFailedAttempts(db, user.id);
          markSessionVerified(req);
          res.status(200).json({ ok: true });
        })
        .catch(next);
    },
  );

  route(router, 'post', '/mfa/reset', { roles: ['admin'] }, db, (req, res, next) => {
    const clock = now();
    requireUser(db, req, res, clock)
      .then(async (actor) => {
        if (!actor) {
          return;
        }
        if (actor.role !== 'admin') {
          sendError(res, 403, 'FORBIDDEN', 'Only an admin can reset an authenticator.');
          return;
        }
        const parsed = resetSchema.safeParse(req.body);
        if (!parsed.success) {
          sendError(res, 400, 'VALIDATION', 'User id is not valid.');
          return;
        }
        const target = await findUserById(db, parsed.data.userId);
        if (!target) {
          sendError(res, 404, 'NOT_FOUND', 'User was not found.');
          return;
        }
        const trail = auditFromRequest(req, res);
        // WHY: the secret, the flag, the backup codes, the audit row, and the sessions commit
        // together. Clearing the flag first would leave a live session that still says the
        // factor was checked. The audit names the admin and the person, and not the secret.
        await withTransaction(db, async (client) => {
          await client.query(
            `UPDATE users
             SET totp_secret_enc = NULL, totp_enabled = false, totp_last_step = NULL,
                 failed_attempts = 0, locked_until = NULL
             WHERE id = $1`,
            [target.id],
          );
          await client.query(
            `UPDATE mfa_backup_code SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
            [target.id],
          );
          await client.query(`DELETE FROM "session" WHERE sess->'user'->>'id' = $1`, [target.id]);
          await record(client, {
            actor: { id: actor.id, role: actor.role },
            action: 'mfa_reset',
            entityType: 'user',
            entityId: target.id,
            req: auditRequestFromTrail(trail),
          });
        });
        // WHY: the session delete is not visible to other requests until the commit. Clearing
        // the read cache before that lets a request load the old row and cache it again.
        // Clearing after the commit makes the next request read the missing row.
        clearSessionReadCache();
        res.status(204).end();
      })
      .catch(next);
  });
}
