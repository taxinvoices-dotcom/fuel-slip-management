import type { Router } from 'express';
import type { Pool } from 'pg';
import { mountRouter } from './middleware/authz.ts';
import { createAdminRouter, createVehicleReadRouter } from './modules/admin/http.ts';
import { requireMfa } from './modules/auth/mfa.ts';
import { createAuthRouter } from './modules/auth/routes.ts';

/**
 * WHY: auth stays in front of the authenticator check so a finance user can still enrol.
 * Every later route, including admin and the plate list, is reached only after that check.
 * Staff who have not entered a code are stopped here. Drivers are not asked for a code.
 * Registering the routers with mountRouter keeps the policy walk able to see the full path.
 */
export function mountRoutes(parent: Router, deps: { db: Pool; totpKey: Buffer }): void {
  mountRouter(parent, '/api/auth', createAuthRouter({ db: deps.db, totpKey: deps.totpKey }));
  parent.use(requireMfa(deps.db));
  mountRouter(parent, '/api/admin', createAdminRouter({ db: deps.db }));
  mountRouter(parent, '/api/vehicles', createVehicleReadRouter({ db: deps.db }));
}
