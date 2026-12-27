import { johannesburgDayEnd, johannesburgDayStart } from '../../lib/johannesburgDay.ts';

export const AUDIT_ACTIONS = [
  'login_failed',
  'login_success',
  'password_changed',
  'mfa_failed',
  'mfa_reset',
  'user_created',
  'user_updated',
  'user_enabled',
  'user_disabled',
  'password_reset',
  'vehicle_created',
  'vehicle_updated',
  'vehicle_deactivated',
  'slip_created',
  'slip_viewed',
  'photo_viewed',
  'slip_status_changed',
  'slip_corrected',
  'slip_voided',
  'export_created',
  'credit_recorded',
  'credit_voided',
] as const;

export type AuditSearch = {
  actor: string;
  action: string;
  entity: string;
  from: string;
  to: string;
};

export const emptyAuditSearch: AuditSearch = {
  actor: '',
  action: '',
  entity: '',
  from: '',
  to: '',
};

/**
 * WHY: the audit API takes an actor id, an action name, a record, and timestamps.
 * Empty filters stay out of the query so the first page is the newest 50 events.
 * Dates become Johannesburg day bounds, because a date alone is not a timestamp the API accepts.
 */
export function auditApiQuery(search: AuditSearch, cursor?: string): string {
  const params = new URLSearchParams();
  if (search.actor !== '') {
    params.set('actor', search.actor);
  }
  if (search.action !== '') {
    params.set('action', search.action);
  }
  if (search.entity !== '') {
    params.set('entity', search.entity);
  }
  if (search.from !== '') {
    params.set('from', johannesburgDayStart(search.from));
  }
  if (search.to !== '') {
    params.set('to', johannesburgDayEnd(search.to));
  }
  if (cursor !== undefined && cursor !== '') {
    params.set('cursor', cursor);
  }
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}
