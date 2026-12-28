export const ACTORS = ['anonymous', 'driver', 'finance', 'admin'] as const;

export type Actor = (typeof ACTORS)[number];

/**
 * WHY: the expected status lives in one table so a new route cannot be added without saying
 * who may call it. An empty body is sent on purpose: a public route answers its validation
 * error, and a guarded route answers 401 or 403 before the handler runs.
 */
export const authzMatrix: Record<string, Record<Actor, number>> = {
  'GET /healthz': { anonymous: 200, driver: 200, finance: 200, admin: 200 },
  'GET /metrics': { anonymous: 200, driver: 200, finance: 200, admin: 200 },
  'GET /readyz': { anonymous: 200, driver: 200, finance: 200, admin: 200 },
  'GET /api/openapi.json': { anonymous: 200, driver: 200, finance: 200, admin: 200 },
  'POST /api/auth/login': { anonymous: 400, driver: 400, finance: 400, admin: 400 },
  'POST /api/auth/logout': { anonymous: 204, driver: 204, finance: 204, admin: 204 },
  'GET /api/auth/me': { anonymous: 401, driver: 200, finance: 200, admin: 200 },
  'POST /api/auth/change-password': { anonymous: 401, driver: 400, finance: 400, admin: 400 },
  'POST /api/auth/mfa/setup': { anonymous: 401, driver: 403, finance: 200, admin: 200 },
  'POST /api/auth/mfa/verify': { anonymous: 401, driver: 403, finance: 400, admin: 400 },
  'POST /api/auth/mfa/challenge': { anonymous: 401, driver: 403, finance: 400, admin: 400 },
  'POST /api/auth/mfa/reset': { anonymous: 401, driver: 403, finance: 403, admin: 400 },
  'GET /api/admin/users': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/users': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'PATCH /api/admin/users/:id': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/users/:id/disable': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/users/:id/enable': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/users/:id/reset-password': {
    anonymous: 401,
    driver: 403,
    finance: 403,
    admin: 403,
  },
  'POST /api/admin/users/:id/reset-mfa': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/admin/audit': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/admin/audit/:id': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/admin/vehicles': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/vehicles': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'PATCH /api/admin/vehicles/:id': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/admin/vehicles/:id/deactivate': {
    anonymous: 401,
    driver: 403,
    finance: 403,
    admin: 403,
  },
  'GET /api/vehicles/active': { anonymous: 401, driver: 200, finance: 403, admin: 403 },
  'GET /api/finance/alerts/summary': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/filters': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/alerts/metrics': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/totals/summary': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/totals': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/totals/series': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/finance/credit': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/credit': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/credit/summary': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/finance/credit/:id/void': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/export': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/slips': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/slips/:id': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/slips/:id/history': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'GET /api/finance/slips/:id/photo-url': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/finance/slips/:id/status': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'PATCH /api/finance/slips/:id': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/finance/slips/:id/void': { anonymous: 401, driver: 403, finance: 403, admin: 403 },
  'POST /api/slips': { anonymous: 401, driver: 400, finance: 403, admin: 403 },
  'GET /api/slips/mine': { anonymous: 401, driver: 200, finance: 403, admin: 403 },
  'GET /api/slips/:id/photo-url': { anonymous: 401, driver: 404, finance: 403, admin: 403 },
  'GET /api/slips/:id': { anonymous: 401, driver: 404, finance: 403, admin: 403 },
};
