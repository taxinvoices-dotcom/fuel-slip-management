import type { Pool } from 'pg';
import type { AuditAction } from './actions.ts';
import { stripSecrets } from './record.ts';

const PAGE_SIZE = 50;

export type AuditListFilters = {
  actor?: string;
  action?: AuditAction;
  entity?: string;
  from?: string;
  to?: string;
};

export type AuditListItem = {
  id: string;
  at: string;
  actorId: string | null;
  actorName: string | null;
  actorRole: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  reason: string | null;
  requestId: string | null;
};

export type AuditEventDetail = AuditListItem & {
  before: unknown;
  after: unknown;
};

type AuditRow = {
  id: string;
  at: Date;
  at_text: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  reason: string | null;
  request_id: string | null;
};

export function encodeAuditCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify({ at, id }), 'utf8').toString('base64url');
}

export function decodeAuditCursor(token: string): { at: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
      at?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed.at !== 'string' ||
      typeof parsed.id !== 'string' ||
      !/^\d+$/.test(parsed.id)
    ) {
      return null;
    }
    return { at: parsed.at, id: parsed.id };
  } catch {
    return null;
  }
}

/**
 * WHY: the list is the newest 50 events, using audit_log_at_idx. before, after, and the ip
 * stay off this response. A list of those payloads would repeat secrets and addresses that
 * the row was written to hold for one investigation, not for every page.
 * The cursor stores `at` as the database text, including microseconds. JavaScript dates
 * only keep milliseconds, and a millisecond cursor skips later microseconds in that same
 * millisecond, so the next page would drop events.
 */
export async function listAudit(
  pool: Pool,
  filters: AuditListFilters,
  cursor: { at: string; id: string } | null,
): Promise<{ events: AuditListItem[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const clauses: string[] = [];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    clauses.push(sql.replace('?', `$${params.length}`));
  };
  if (filters.actor !== undefined) {
    add('a.actor_id = ?::uuid', filters.actor);
  }
  if (filters.action !== undefined) {
    add('a.action = ?', filters.action);
  }
  if (filters.entity !== undefined) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filters.entity)) {
      add('a.entity_id = ?', filters.entity);
    } else {
      add('a.entity_type = ?', filters.entity);
    }
  }
  if (filters.from !== undefined) {
    add('a.at >= ?::timestamptz', filters.from);
  }
  if (filters.to !== undefined) {
    add('a.at <= ?::timestamptz', filters.to);
  }
  if (cursor) {
    params.push(cursor.at, cursor.id);
    clauses.push(`(a.at, a.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
  }
  params.push(PAGE_SIZE + 1);
  const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
  const result = await pool.query<AuditRow>(
    `-- audit_log_at_idx (at DESC). The id breaks ties so a keyset page does not repeat a row.
     SELECT a.id::text AS id,
            a.at,
            a.at::text AS at_text,
            a.actor_id,
            actor.name AS actor_name,
            a.actor_role,
            a.action,
            a.entity_type,
            a.entity_id,
            a.reason,
            a.request_id
     FROM audit_log AS a
     LEFT JOIN users AS actor ON actor.id = a.actor_id
     ${where}
     ORDER BY a.at DESC, a.id DESC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = result.rows.length > PAGE_SIZE;
  const rows = hasMore ? result.rows.slice(0, PAGE_SIZE) : result.rows;
  const events = rows.map((row) => ({
    id: row.id,
    at: row.at.toISOString(),
    actorId: row.actor_id,
    actorName: row.actor_name,
    actorRole: row.actor_role,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    reason: row.reason,
    requestId: row.request_id,
  }));
  const last = rows.at(-1);
  return {
    events,
    nextCursor: hasMore && last ? encodeAuditCursor(last.at_text, last.id) : null,
  };
}

/**
 * WHY: before and after stay off the list, because a page of those payloads would repeat
 * every investigation snapshot. One opened row can show them. Secrets are stripped again
 * on the way out, so a row written before that rule still cannot hand a hash to the screen.
 */
export async function readAuditEvent(pool: Pool, id: string): Promise<AuditEventDetail | null> {
  const result = await pool.query<AuditRow & { before: unknown; after: unknown }>(
    `SELECT a.id::text AS id,
            a.at,
            a.at::text AS at_text,
            a.actor_id,
            actor.name AS actor_name,
            a.actor_role,
            a.action,
            a.entity_type,
            a.entity_id,
            a.reason,
            a.request_id,
            a.before,
            a.after
     FROM audit_log AS a
     LEFT JOIN users AS actor ON actor.id = a.actor_id
     WHERE a.id = $1::bigint`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    at: row.at.toISOString(),
    actorId: row.actor_id,
    actorName: row.actor_name,
    actorRole: row.actor_role,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    reason: row.reason,
    requestId: row.request_id,
    before: row.before === null ? null : stripSecrets(row.before),
    after: row.after === null ? null : stripSecrets(row.after),
  };
}
