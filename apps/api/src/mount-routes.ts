import type { Router } from 'express';
import type { Pool, PoolClient } from 'pg';
import { mountRouter } from './middleware/authz.ts';
import { createAdminRouter, createVehicleReadRouter } from './modules/admin/http.ts';
import { createAuditRouter } from './modules/audit/http.ts';
import { requireMfa } from './modules/auth/mfa.ts';
import { createAuthRouter } from './modules/auth/routes.ts';
import { createCreditRouter } from './modules/credit/http.ts';
import { createFinanceAlertRouter } from './modules/finance/alerts.ts';
import { createFinanceFilterRouter } from './modules/finance/filters.ts';
import { createFinanceSlipRouter } from './modules/slips/finance-http.ts';
import { createSlipRouter } from './modules/slips/http.ts';
import { createTotalsRouter } from './modules/totals/http.ts';
import type { PhotoStorage } from './modules/storage/s3.ts';

/**
 * WHY: auth stays in front of the authenticator check so a finance user can still enrol.
 * Every later route, including admin and the plate list, is reached only after that check.
 * Staff who have not entered a code are stopped here. Drivers are not asked for a code.
 * The week start defaults to Monday, which is also the environment default, so a test that
 * does not care about the week still mounts the totals routes.
 * Registering the routers with mountRouter keeps the policy walk able to see the full path.
 */
export function mountRoutes(
  parent: Router,
  deps: {
    db: Pool;
    totpKey: Buffer;
    storage: PhotoStorage;
    weekStartsOn?: number;
    onInserted?: (client: PoolClient) => Promise<void>;
    cacheReads?: boolean;
  },
): void {
  mountRouter(parent, '/api/auth', createAuthRouter({ db: deps.db, totpKey: deps.totpKey }));
  parent.use(requireMfa(deps.db));
  mountRouter(parent, '/api/admin', createAdminRouter({ db: deps.db }));
  mountRouter(parent, '/api/admin', createAuditRouter({ db: deps.db }));
  mountRouter(parent, '/api/vehicles', createVehicleReadRouter({ db: deps.db }));
  mountRouter(parent, '/api/finance', createFinanceAlertRouter({ db: deps.db }));
  mountRouter(parent, '/api/finance', createFinanceFilterRouter({ db: deps.db }));
  mountRouter(
    parent,
    '/api/finance',
    createTotalsRouter({ db: deps.db, weekStartsOn: deps.weekStartsOn ?? 1 }),
  );
  mountRouter(parent, '/api/finance', createCreditRouter({ db: deps.db }));
  mountRouter(
    parent,
    '/api/finance',
    createFinanceSlipRouter({
      db: deps.db,
      storage: deps.storage,
      cacheReads: deps.cacheReads === true,
    }),
  );
  mountRouter(
    parent,
    '/api/slips',
    createSlipRouter({ db: deps.db, storage: deps.storage, onInserted: deps.onInserted }),
  );
}
