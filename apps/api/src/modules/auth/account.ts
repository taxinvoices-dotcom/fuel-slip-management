import type { UserRole } from '@fsms/shared';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { withTransaction } from '../../db/tx.ts';
import type { AuditAction } from '../audit/actions.ts';
import { auditRequestFromTrail, record } from '../audit/record.ts';
import { lockDurationMs } from './lockout.ts';
import { clearSessionReadCache } from './session.ts';

export const INVALID_LOGIN_MESSAGE = 'Email or password is incorrect. Check both and try again.';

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
  await record(client, {
    actor: { id: user.id, role: user.role },
    action,
    entityType: 'user',
    entityId: user.id,
    req: auditRequestFromTrail(trail),
  });
}

/**
 * WHY: the failure count and the audit row commit together. A count without the row would
 * lock someone and leave no trace. A row without the count would let the next attempt start
 * from zero. Two wrong passwords can both read 4 and both write 5 if this process adds one
 * and stores that number. The database adds one and returns the stored count. The lock time
 * is chosen in the same statement. A count that is not a multiple of five keeps the lock the
 * other request just wrote, instead of clearing it.
 */
export async function recordFailedLogin(
  db: Pool,
  user: AuthUser,
  now: Date,
  trail: AuditTrail,
  action: 'login_failed' | 'mfa_failed' = 'login_failed',
): Promise<void> {
  const atFive = lockDurationMs(5);
  const atTen = lockDurationMs(10);
  const atFifteen = lockDurationMs(15);
  if (atFive === null || atTen === null || atFifteen === null) {
    throw new Error('Lock duration is missing.');
  }
  const lockAt = (duration: number): Date => new Date(now.getTime() + duration);
  await withTransaction(db, async (client) => {
    const updated = await client.query<{ failed_attempts: number }>(
      `UPDATE users
       SET failed_attempts = failed_attempts + 1,
           locked_until = CASE
             WHEN (failed_attempts + 1) % 5 <> 0 THEN locked_until
             WHEN (failed_attempts + 1) = 5 THEN $2
             WHEN (failed_attempts + 1) = 10 THEN $3
             ELSE $4
           END
       WHERE id = $1
       RETURNING failed_attempts`,
      [user.id, lockAt(atFive), lockAt(atTen), lockAt(atFifteen)],
    );
    if (updated.rows[0]?.failed_attempts === undefined) {
      throw new Error('Failed login did not update a user.');
    }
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
    clearSessionReadCache();
    await insertAudit(client, 'password_changed', user, trail);
  });
  // WHY: the session delete clears the read cache before the commit. A request that lands
  // in that gap can load the old row and cache it again. After the commit, that copy would
  // keep the other phone signed in for a second. Clearing again makes the next request
  // read the missing row.
  clearSessionReadCache();
}
