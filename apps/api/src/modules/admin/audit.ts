import type { PoolClient } from 'pg';
import { auditRequestFromTrail, record } from '../audit/record.ts';
import type { AuditAction } from '../audit/actions.ts';
import type { AuditTrail } from '../auth/account.ts';

export type AuditSnapshot = Record<string, unknown> | null;

/**
 * WHY: the history row commits with the change that caused it. before and after are the
 * fields a person can see. record() removes password, hash, token, and secret keys, so a
 * copy of the audit log is not a copy of the secrets.
 */
export async function writeChangeAudit(
  client: PoolClient,
  event: {
    actorId: string;
    actorRole: string;
    action: AuditAction;
    entityType: 'user' | 'vehicle';
    entityId: string;
    before: AuditSnapshot;
    after: AuditSnapshot;
    trail: AuditTrail;
  },
): Promise<void> {
  await record(client, {
    actor: { id: event.actorId, role: event.actorRole },
    action: event.action,
    entityType: event.entityType,
    entityId: event.entityId,
    before: event.before,
    after: event.after,
    req: auditRequestFromTrail(event.trail),
  });
}
