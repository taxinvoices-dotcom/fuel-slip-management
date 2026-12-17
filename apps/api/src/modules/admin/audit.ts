import type { PoolClient } from 'pg';
import type { AuditTrail } from '../auth/account.ts';

export type AuditSnapshot = Record<string, unknown> | null;

/**
 * WHY: the history row commits with the change that caused it. before and after are the
 * fields a person can see. Password hashes, one-time passwords, and authenticator secrets
 * are never placed in those objects, so a copy of the audit log is not a copy of the secrets.
 */
export async function writeChangeAudit(
  client: PoolClient,
  event: {
    actorId: string;
    actorRole: string;
    action: string;
    entityType: 'user' | 'vehicle';
    entityId: string;
    before: AuditSnapshot;
    after: AuditSnapshot;
    trail: AuditTrail;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (
       actor_id, actor_role, action, entity_type, entity_id, before, after, ip, user_agent, request_id
     )
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)`,
    [
      event.actorId,
      event.actorRole,
      event.action,
      event.entityType,
      event.entityId,
      event.before === null ? null : JSON.stringify(event.before),
      event.after === null ? null : JSON.stringify(event.after),
      event.trail.ip,
      event.trail.userAgent,
      event.trail.requestId,
    ],
  );
}
