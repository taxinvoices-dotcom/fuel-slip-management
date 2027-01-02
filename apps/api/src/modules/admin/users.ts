import type { UserRole } from '@fsms/shared';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { withTransaction } from '../../db/tx.ts';
import type { AuditTrail } from '../auth/account.ts';
import { hashPassword } from '../auth/password.ts';
import { clearSessionReadCache, destroyAllSessionsForUser } from '../auth/session.ts';
import { writeChangeAudit, type AuditSnapshot } from './audit.ts';
import { generateOneTimePassword } from './password.ts';
import { blockAdminRemoval, likePattern, type RemovalBlock } from './rules.ts';

const USER_COLUMNS = `id, name, email::text AS email, phone, role::text AS role, is_active,
  must_change_password, totp_enabled`;

export type ManagedUser = {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  totpEnabled: boolean;
};

export type UserPage = {
  users: ManagedUser[];
  nextCursor: string | null;
};

export type Conflict = {
  status: 409;
  code: 'SELF_ACTION' | 'LAST_ADMIN' | 'EMAIL_TAKEN';
  message: string;
};

type Actor = { id: string; role: UserRole };

type UserRecord = ManagedUser & { createdAt: Date };

const removalMessage: Record<RemovalBlock, Conflict> = {
  SELF: {
    status: 409,
    code: 'SELF_ACTION',
    message: 'You cannot disable or demote your own account.',
  },
  LAST_ADMIN: {
    status: 409,
    code: 'LAST_ADMIN',
    message: 'The last active admin cannot be removed.',
  },
};

function isRole(value: string): value is UserRole {
  return value === 'driver' || value === 'finance' || value === 'admin';
}

function mapUser(row: QueryResultRow): UserRecord {
  const id = row['id'];
  const name = row['name'];
  const email = row['email'];
  const role = row['role'];
  const createdAt = row['created_at'];
  if (
    typeof id !== 'string' ||
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof role !== 'string' ||
    !isRole(role) ||
    !(createdAt instanceof Date)
  ) {
    throw new Error('user row is incomplete');
  }
  const phone = row['phone'];
  return {
    id,
    name,
    email,
    phone: typeof phone === 'string' ? phone : null,
    role,
    isActive: row['is_active'] === true,
    mustChangePassword: row['must_change_password'] === true,
    totpEnabled: row['totp_enabled'] === true,
    createdAt,
  };
}

function snapshot(user: ManagedUser): AuditSnapshot {
  return {
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    totpEnabled: user.totpEnabled,
  };
}

function withoutCreatedAt(user: UserRecord): ManagedUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    isActive: user.isActive,
    mustChangePassword: user.mustChangePassword,
    totpEnabled: user.totpEnabled,
  };
}

function isUniqueEmail(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

async function otherActiveAdmins(client: PoolClient, userId: string): Promise<number> {
  const result = await client.query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' AND is_active = true AND id <> $1 FOR UPDATE`,
    [userId],
  );
  return result.rows.length;
}

async function lockUser(client: PoolClient, userId: string): Promise<UserRecord | null> {
  const result = await client.query<QueryResultRow>(
    `SELECT ${USER_COLUMNS}, created_at FROM users WHERE id = $1 FOR UPDATE`,
    [userId],
  );
  const row = result.rows[0];
  return row ? mapUser(row) : null;
}

/**
 * WHY: the page is a keyset on the newest rows, not an offset. Offset skips rows by counting,
 * so a user created while someone is paging would be shown twice or missed. The cursor is
 * the id of the last row already returned, and the database compares that row's own timestamp.
 * The search text is a bound pattern, so a quote or a percent sign cannot change the query.
 */
export async function listUsers(
  db: Pool,
  input: { limit: number; cursorId: string | null; search: string | null },
): Promise<UserPage> {
  const pattern = input.search === null ? null : likePattern(input.search);
  const result = await db.query<QueryResultRow>(
    `SELECT ${USER_COLUMNS}, created_at
     FROM users
     WHERE ($1::text IS NULL OR name ILIKE $1 ESCAPE '\\' OR email::text ILIKE $1 ESCAPE '\\')
       AND (
         $2::uuid IS NULL
         OR (created_at, id) < (SELECT created_at, id FROM users WHERE id = $2)
       )
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [pattern, input.cursorId, input.limit + 1],
  );
  const records = result.rows.map(mapUser);
  const hasMore = records.length > input.limit;
  const page = hasMore ? records.slice(0, input.limit) : records;
  const last = page.at(-1);
  return {
    users: page.map(withoutCreatedAt),
    nextCursor: hasMore && last ? last.id : null,
  };
}

/**
 * WHY: the plain password is returned to the admin and then dropped. The hash, the
 * must-change flag, and the audit row commit together. The audit snapshot is the public
 * profile, so the one-time password and the hash are not in the history.
 */
export async function createManagedUser(
  db: Pool,
  actor: Actor,
  input: { name: string; email: string; phone: string | null; role: UserRole },
  trail: AuditTrail,
): Promise<{ user: ManagedUser; password: string } | Conflict> {
  const password = generateOneTimePassword({ email: input.email, name: input.name });
  const passwordHash = await hashPassword(password);
  try {
    const user = await withTransaction(db, async (client) => {
      const inserted = await client.query<QueryResultRow>(
        `INSERT INTO users (name, email, phone, role, password_hash, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, $5, true, true)
         RETURNING ${USER_COLUMNS}, created_at`,
        [input.name, input.email, input.phone, input.role, passwordHash],
      );
      const row = inserted.rows[0];
      if (!row) {
        throw new Error('user insert returned no row');
      }
      const created = mapUser(row);
      await writeChangeAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'user_created',
        entityType: 'user',
        entityId: created.id,
        before: null,
        after: snapshot(created),
        trail,
      });
      return withoutCreatedAt(created);
    });
    return { user, password };
  } catch (error) {
    if (isUniqueEmail(error)) {
      return {
        status: 409,
        code: 'EMAIL_TAKEN',
        message: 'An account with that email already exists.',
      };
    }
    throw error;
  }
}

async function removalBlock(
  client: PoolClient,
  actorId: string,
  target: UserRecord,
): Promise<RemovalBlock | null> {
  if (target.role !== 'admin' || !target.isActive) {
    return null;
  }
  const others = await otherActiveAdmins(client, target.id);
  return blockAdminRemoval({
    actorId,
    targetId: target.id,
    targetRole: target.role,
    targetIsActive: target.isActive,
    otherActiveAdminCount: others,
  });
}

/**
 * WHY: a role change and the end of that person's sessions commit together. Changing the
 * role first and failing to delete the sessions would leave a finance session that still
 * says it is an admin. Name and phone edits do not end sessions, because the signed-in
 * person is still the same account.
 */
export async function updateManagedUser(
  db: Pool,
  actor: Actor,
  userId: string,
  input: { name?: string; phone?: string | null; role?: UserRole },
  trail: AuditTrail,
): Promise<ManagedUser | Conflict | 'NOT_FOUND'> {
  const saved = await withTransaction(db, async (client) => {
    const current = await lockUser(client, userId);
    if (!current) {
      return 'NOT_FOUND';
    }
    const nextRole = input.role ?? current.role;
    if (current.role === 'admin' && nextRole !== 'admin') {
      const block = await removalBlock(client, actor.id, current);
      if (block) {
        return removalMessage[block];
      }
    }
    const nextName = input.name ?? current.name;
    const nextPhone = input.phone === undefined ? current.phone : input.phone;
    const updated = await client.query<QueryResultRow>(
      `UPDATE users
       SET name = $2, phone = $3, role = $4
       WHERE id = $1
       RETURNING ${USER_COLUMNS}, created_at`,
      [userId, nextName, nextPhone, nextRole],
    );
    const row = updated.rows[0];
    if (!row) {
      return 'NOT_FOUND';
    }
    const saved = mapUser(row);
    if (nextRole !== current.role) {
      await destroyAllSessionsForUser(client, userId);
    }
    await writeChangeAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'user_updated',
      entityType: 'user',
      entityId: userId,
      before: snapshot(current),
      after: snapshot(saved),
      trail,
    });
    return withoutCreatedAt(saved);
  });
  // WHY: the session delete clears the read cache before the commit. A request that lands
  // in that gap can load the old row and cache it again. After the commit, that copy would
  // keep the old role signed in for a second. Clearing again makes the next request read
  // the missing row.
  clearSessionReadCache();
  return saved;
}

/**
 * WHY: a disabled person must lose the server session in the same commit as the flag.
 * Deleting the session afterwards can fail and leave the lost phone signed in. The row
 * stays, with deactivated_at set, because users are not deleted.
 */
export async function setUserActive(
  db: Pool,
  actor: Actor,
  userId: string,
  active: boolean,
  trail: AuditTrail,
): Promise<'OK' | 'NOT_FOUND' | Conflict> {
  const result = await withTransaction(db, async (client) => {
    const current = await lockUser(client, userId);
    if (!current) {
      return 'NOT_FOUND';
    }
    if (!active) {
      const block = await removalBlock(client, actor.id, current);
      if (block) {
        return removalMessage[block];
      }
    }
    if (current.isActive === active) {
      return 'OK';
    }
    await client.query(
      `UPDATE users
       SET is_active = $2, deactivated_at = CASE WHEN $2 THEN NULL ELSE now() END
       WHERE id = $1`,
      [userId, active],
    );
    if (!active) {
      await destroyAllSessionsForUser(client, userId);
    }
    const after = { ...snapshot(current), isActive: active };
    await writeChangeAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: active ? 'user_enabled' : 'user_disabled',
      entityType: 'user',
      entityId: userId,
      before: snapshot(current),
      after,
      trail,
    });
    return 'OK';
  });
  // WHY: the session delete clears the read cache before the commit. A request that lands
  // in that gap can load the old row and cache it again. After the commit, that copy would
  // keep a disabled driver signed in for a second. Clearing again makes the next request
  // read the missing row.
  clearSessionReadCache();
  return result;
}

/**
 * WHY: the new hash, the must-change flag, and the deleted sessions commit together.
 * Ending the sessions first would sign the person out and then fail to store the password
 * the admin was just shown. The lock is cleared because this reset is how a locked person
 * is let back in. The plain password is not written to the audit row.
 */
export async function resetManagedPassword(
  db: Pool,
  actor: Actor,
  userId: string,
  trail: AuditTrail,
): Promise<{ password: string } | 'NOT_FOUND'> {
  const existing = await db.query<{ name: string; email: string }>(
    `SELECT name, email::text AS email FROM users WHERE id = $1`,
    [userId],
  );
  const identity = existing.rows[0];
  if (!identity) {
    return 'NOT_FOUND';
  }
  const password = generateOneTimePassword(identity);
  const passwordHash = await hashPassword(password);
  const saved = await withTransaction(db, async (client) => {
    const current = await lockUser(client, userId);
    if (!current) {
      return 'NOT_FOUND' as const;
    }
    await client.query(
      `UPDATE users
       SET password_hash = $2, must_change_password = true, failed_attempts = 0, locked_until = NULL
       WHERE id = $1`,
      [userId, passwordHash],
    );
    await destroyAllSessionsForUser(client, userId);
    const after = { ...snapshot(current), mustChangePassword: true };
    await writeChangeAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'password_reset',
      entityType: 'user',
      entityId: userId,
      before: snapshot(current),
      after,
      trail,
    });
    return 'OK' as const;
  });
  if (saved === 'NOT_FOUND') {
    return 'NOT_FOUND';
  }
  // WHY: the session delete clears the read cache before the commit. A request that lands
  // in that gap can load the old row and cache it again. After the commit, that copy would
  // keep the old password session alive for a second. Clearing again makes the next request
  // read the missing row.
  clearSessionReadCache();
  return { password };
}

/**
 * WHY: clearing the secret without ending the session would leave a browser that already
 * passed the code check. The secret value is not copied into the audit snapshot. Backup
 * codes are marked used so a code shown at enrolment cannot sign in after the reset.
 */
export async function resetManagedMfa(
  db: Pool,
  actor: Actor,
  userId: string,
  trail: AuditTrail,
): Promise<'OK' | 'NOT_FOUND'> {
  const result = await withTransaction(db, async (client) => {
    const current = await lockUser(client, userId);
    if (!current) {
      return 'NOT_FOUND';
    }
    await client.query(
      `UPDATE users
       SET totp_secret_enc = NULL, totp_enabled = false, totp_last_step = NULL,
           failed_attempts = 0, locked_until = NULL
       WHERE id = $1`,
      [userId],
    );
    await client.query(
      `UPDATE mfa_backup_code SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    await destroyAllSessionsForUser(client, userId);
    const after = { ...snapshot(current), totpEnabled: false };
    await writeChangeAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'mfa_reset',
      entityType: 'user',
      entityId: userId,
      before: snapshot(current),
      after,
      trail,
    });
    return 'OK';
  });
  // WHY: the session delete clears the read cache before the commit. A request that lands
  // in that gap can load the old row and cache it again. After the commit, that copy would
  // keep a session that already passed the old authenticator. Clearing again makes the next
  // request read the missing row.
  clearSessionReadCache();
  return result;
}
