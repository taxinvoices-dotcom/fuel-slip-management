import type { IncomingHttpHeaders } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import { auditIp } from '../auth/audit-request.ts';
import type { AuditTrail } from '../auth/account.ts';
import type { AuditAction } from './actions.ts';

const USER_AGENT_MAX = 300;
const SECRET_KEYS = new Set(['password', 'password_hash', 'totp_secret_enc', 'token', 'secret']);

export type AuditActor = {
  id: string;
  role: string;
};

export type AuditRequest = {
  ip?: string;
  id?: string;
  headers?: IncomingHttpHeaders;
  get?(name: string): string | undefined;
};

type Queryable = Pool | PoolClient;

/**
 * WHY: a snapshot copied from a user row can still hold a hash or a token under a nested key.
 * Dropping those names here means a caller cannot accidentally store them. The check walks
 * arrays and objects, because a secret inside a list is still a secret.
 */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecrets(item));
  }
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (SECRET_KEYS.has(key)) {
        continue;
      }
      copy[key] = stripSecrets(nested);
    }
    return copy;
  }
  return value;
}

function requestIdFrom(req: AuditRequest): string {
  if (typeof req.id === 'string' && req.id.length > 0) {
    return req.id.slice(0, 128);
  }
  const header = req.headers?.['x-request-id'];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    return value;
  }
  return 'unknown';
}

function userAgentFrom(req: AuditRequest): string | null {
  const agent = req.get?.('user-agent');
  if (agent === undefined || agent.length === 0) {
    return null;
  }
  return agent.slice(0, USER_AGENT_MAX);
}

/**
 * WHY: one insert is the only way a row is written, so the ip, the browser, and the request
 * id are taken from the request in one place. Passing the transaction client makes the row
 * roll back with the change. Passing the pool writes the row on its own.
 */
export async function record(
  db: Queryable,
  event: {
    actor: AuditActor;
    action: AuditAction;
    entityType: string;
    entityId: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
    req: object;
  },
): Promise<void> {
  const before =
    event.before === undefined || event.before === null ? null : stripSecrets(event.before);
  const after =
    event.after === undefined || event.after === null ? null : stripSecrets(event.after);
  const req = event.req as AuditRequest;
  await db.query(
    `INSERT INTO audit_log (
       actor_id, actor_role, action, entity_type, entity_id, before, after, reason, ip, user_agent, request_id
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)`,
    [
      event.actor.id,
      event.actor.role,
      event.action,
      event.entityType,
      event.entityId,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
      event.reason ?? null,
      auditIp(typeof req.ip === 'string' ? req.ip : undefined),
      userAgentFrom(req),
      requestIdFrom(req),
    ],
  );
}

/**
 * WHY: older functions already hold the ip, the browser, and the request id taken off the
 * request. This builds the same shape record() reads, so those functions do not invent a second insert.
 */
export function auditRequestFromTrail(trail: AuditTrail): AuditRequest {
  return {
    ip: trail.ip ?? undefined,
    id: trail.requestId,
    get(name: string) {
      return name.toLowerCase() === 'user-agent' ? (trail.userAgent ?? undefined) : undefined;
    },
  };
}
