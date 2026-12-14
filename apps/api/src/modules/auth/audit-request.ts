import { isIP } from 'node:net';
import type { Request, Response } from 'express';
import type { AuditTrail } from './account.ts';

const USER_AGENT_MAX = 300;

export function requestId(res: Response): string {
  const id = res.locals.requestId;
  return typeof id === 'string' ? id : 'unknown';
}

/**
 * WHY: a forged forwarding header must not be stored as an inet address. A bad value would
 * make the audit insert fail for a real account and return 500, while an unknown email would
 * still return 401. That status difference would reveal which addresses are registered.
 * An IPv4-mapped address is stored as the IPv4 form so the row matches the client address.
 */
export function auditIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const normalized = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  if (isIP(normalized) === 0) {
    return null;
  }
  return normalized;
}

export function auditFromRequest(req: Request, res: Response): AuditTrail {
  const agent = req.get('user-agent');
  return {
    ip: auditIp(req.ip),
    userAgent: agent === undefined ? null : agent.slice(0, USER_AGENT_MAX),
    requestId: requestId(res),
  };
}
