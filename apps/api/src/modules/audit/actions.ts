/**
 * WHY: a mistyped action would become a row the admin screen cannot filter, and a later
 * report would miss it. The list is the only set of names. A string that is not in it
 * fails the TypeScript build instead of being stored.
 */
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

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
