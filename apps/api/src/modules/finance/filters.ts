import type { Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { errorBody } from '../../lib/errors.ts';
import { queryKeysAllowed } from '../../lib/input.ts';
import { route } from '../../middleware/authz.ts';
import { requestId } from '../auth/audit-request.ts';

export type FinanceFilterOptions = {
  drivers: { id: string; name: string }[];
  vehicles: { id: string; registration: string }[];
};

/**
 * WHY: the finance filters need names and plates, not the admin user record. Emails stay
 * off this list so a totals screen cannot become a directory of every login.
 */
export async function readFinanceFilters(db: Pool): Promise<FinanceFilterOptions> {
  const drivers = await db.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM users
     WHERE role = 'driver' AND is_active = true
     ORDER BY name, id`,
  );
  const vehicles = await db.query<{ id: string; registration: string }>(
    `SELECT id, registration
     FROM vehicles
     WHERE is_active = true
     ORDER BY registration, id`,
  );
  return { drivers: drivers.rows, vehicles: vehicles.rows };
}

/**
 * WHY: finance and admin share the same home filters. A driver must not read the company
 * driver list from this route.
 */
export function createFinanceFilterRouter(deps: { db: Pool }): Router {
  const router = createRouter();
  route(router, 'get', '/filters', { roles: ['finance', 'admin'] }, deps.db, (req, res, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      res.status(400).json(errorBody('VALIDATION', 'The query is not valid.', requestId(res)));
      return;
    }
    readFinanceFilters(deps.db)
      .then((options) => {
        res.status(200).json(options);
      })
      .catch(next);
  });
  return router;
}
