import type { UserRole } from '@fsms/shared';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { withTransaction } from '../../db/tx.ts';
import { lockDurationMs } from './lockout.ts';

export const INVALID_LOGIN_MESSAGE = 'Email or password is incorrect';

export type AuthProfile = {
  id: string;
  name: string;
  role: UserRole;
  mustChangePassword: boolean;
  mfaRequired: boolean;
  mfaEnrolled: boolean;
};

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  passwordHash: string;
  isActive: boolean;
  mustChangePassword: boolean;
  totpEnabled: boolean;
  failedAttempts: number;
  lockedUntil: Date | null;
};

export type AuditTrail = {
  ip: string | null;
  userAgent: string | null;
  requestId: string;
};

type AuditAction =
  'login_failed' | 'login_success' | 'password_changed' | 'mfa_failed' | 'mfa_reset';

/**
 * WHY: finance and admin can see every slip, so the response tells the client a second factor
 * is required. Drivers are not. The enrolled flag is the database column, which stays false
 * until that factor is turned on, so a client cannot skip the step by wishing it.
 */
export function toAuthProfile(user: AuthUser): AuthProfile {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
    mfaRequired: user.role === 'finance' || user.role === 'admin',
    mfaEnrolled: user.totpEnabled,
  };
}

export function isLoginLocked(user: AuthUser, now: Date): boolean {
  return user.lockedUntil !== null && user.lockedUntil.getTime() > now.getTime();
}

function isUserRole(value: string): value is UserRole {
  return value === 'driver' || value === 'finance' || value === 'admin';
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string' && value.length > 0) {
    return new Date(value);
  }
  return null;
}

function mapUser(row: QueryResultRow): AuthUser {
  const role = row['role'];
  const id = row['id'];
  const name = row['name'];
  const email = row['email'];
  const passwordHash = row['password_hash'];
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof passwordHash !== 'string' ||
    typeof role !== 'string' ||
    !isUserRole(role)
  ) {
    throw new Error('user row is incomplete');
  }
  const attempts = row['failed_attempts'];
  return {
    id,
    name,
    email,
    role,
    passwordHash,
    isActive: row['is_active'] === true,
    mustChangePassword: row['must_change_password'] === true,
    totpEnabled: row['totp_enabled'] === true,
    failedAttempts: typeof attempts === 'number' ? attempts : Number(attempts),
    lockedUntil: asDate(row['locked_until']),
  };
}

/**
 * WHY: citext compares the address without regard to case, so Ndabe@ and ndabe@ are one
 * person. The hash stays on this type and is never copied into a response or a log line.
 */
export async function findUserByEmail(db: Pool, email: string): Promise<AuthUser | null> {
  const result = await db.query<QueryResultRow>(
    `SELECT id, name, email::text AS email, role::text AS role, password_hash, is_active,
            must_change_password, totp_enabled, failed_attempts, locked_until
     FROM users
     WHERE email = $1`,
    [email],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return mapUser(row);
}

export async function findUserById(db: Pool, id: string): Promise<AuthUser | null> {
  const result = await db.query<QueryResultRow>(
    `SELECT id, name, email::text AS email, role::text AS role, password_hash, is_active,
            must_change_password, totp_enabled, failed_attempts, locked_until
     FROM users
     WHERE id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return mapUser(row);
}

export type AuditEvent = {
  action: string;
  ip: string | null;
  userAgent: string | null;
  before: string | null;
  after: string | null;
  reason: string | null;
};

/**
 * WHY: callers show the address to a person and to a test. Reading the inet column as text
 * would add the netmask, and the value would no longer match the address that was stored.
 */
export async function findAuditEvents(db: Pool, actorId: string): Promise<AuditEvent[]> {
  const result = await db.query<{
    action: string;
    ip: string | null;
    user_agent: string | null;
    before: string | null;
    after: string | null;
    reason: string | null;
  }>(
    `SELECT action,
            -- WHY: inet text output includes the netmask. host() returns the plain address.
            host(ip) AS ip,
            user_agent,
            before::text AS before,
            after::text AS after,
            reason
     FROM audit_log
     WHERE actor_id = $1
     ORDER BY id`,
    [actorId],
  );
  return result.rows.map((row) => ({
    action: row.action,
    ip: row.ip,
    userAgent: row.user_agent,
    before: row.before,
    after: row.after,
    reason: row.reason,
  }));
}

async function insertAudit(
  client: PoolClient,
  action: AuditAction,
  user: AuthUser,
  trail: AuditTrail,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (actor_id, actor_role, action, entity_type, entity_id, ip, user_agent, request_id)
     VALUES ($1, $2, $3, 'user', $4, $5, $6, $7)`,
    [user.id, user.role, action, user.id, trail.ip, trail.userAgent, trail.requestId],
  );
}

/**
 * WHY: the failure count and the audit row commit together. A count without the row would
 * lock someone and leave no trace. A row without the count would let the next attempt start
 * from zero. The lock time is computed from the new total, not from this process's memory.
 */
export async function recordFailedLogin(
  db: Pool,
  user: AuthUser,
  now: Date,
  trail: AuditTrail,
  action: 'login_failed' | 'mfa_failed' = 'login_failed',
): Promise<void> {
  const nextAttempts = user.failedAttempts + 1;
  const duration = lockDurationMs(nextAttempts);
  const lockedUntil = duration === null ? null : new Date(now.getTime() + duration);
  await withTransaction(db, async (client) => {
    await client.query(
      `UPDATE users SET failed_attempts = failed_attempts + 1, locked_until = $2 WHERE id = $1`,
      [user.id, lockedUntil],
    );
    await insertAudit(client, action, user, trail);
  });
}

/**
 * WHY: a correct authenticator code ends the lock. Leaving the counter in place would lock
 * the person on the next mistyped digit even though this code just succeeded. This does not
 * write a login row, because the password was already accepted.
 */
export async function clearFailedAttempts(db: Pool, userId: string): Promise<void> {
  await db.query(`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1`, [
    userId,
  ]);
}

/**
 * WHY: a correct password clears the counter and the lock. Leaving the old count in place
 * would lock the person on the next mistype even though they just proved the password.
 */
export async function recordSuccessfulLogin(
  db: Pool,
  user: AuthUser,
  trail: AuditTrail,
): Promise<void> {
  await withTransaction(db, async (client) => {
    await client.query(`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1`, [
      user.id,
    ]);
    await insertAudit(client, 'login_success', user, trail);
  });
}

/**
 * WHY: the new hash, the cleared "must change" flag, the other sessions, and the audit row
 * commit together. Ending the other sessions first would sign phones out and then fail to
 * store the new password. The current session id is kept.
 */
export async function recordPasswordChange(
  db: Pool,
  user: AuthUser,
  newHash: string,
  keepSessionId: string,
  trail: AuditTrail,
): Promise<void> {
  await withTransaction(db, async (client) => {
    await client.query(
      `UPDATE users
       SET password_hash = $2, must_change_password = false, failed_attempts = 0, locked_until = NULL
       WHERE id = $1`,
      [user.id, newHash],
    );
    await client.query(`DELETE FROM "session" WHERE sess->'user'->>'id' = $1 AND sid <> $2`, [
      user.id,
      keepSessionId,
    ]);
    await insertAudit(client, 'password_changed', user, trail);
  });
}
