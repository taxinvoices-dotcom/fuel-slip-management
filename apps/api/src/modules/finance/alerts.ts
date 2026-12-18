import type { Response, Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { route } from '../../middleware/authz.ts';
import { countAwaitingReview, readOutboxMetrics } from '../mail/deliver.ts';

/**
 * WHY: finance polls this every 15 seconds for the badge. The count is one indexed read,
 * which is enough for a handful of people and does not keep a websocket open. Metrics are
 * the pending queue for the later monitoring phase, not the badge.
 */
export function createFinanceAlertRouter(deps: { db: Pool }): Router {
  const router = createRouter();
  const { db } = deps;

  route(
    router,
    'get',
    '/alerts/summary',
    { roles: ['finance', 'admin'] },
    db,
    (_req, res, next) => {
      countAwaitingReview(db)
        .then((awaitingReview) => {
          res.status(200).json({ awaitingReview });
        })
        .catch(next);
    },
  );

  route(
    router,
    'get',
    '/alerts/metrics',
    { roles: ['finance', 'admin'] },
    db,
    (_req, res, next) => {
      readOutboxMetrics(db)
        .then((metrics) => {
          sendMetrics(res, metrics);
        })
        .catch(next);
    },
  );

  return router;
}

function sendMetrics(
  res: Response,
  metrics: { pending: number; oldestPendingAgeSeconds: number | null },
): void {
  res.status(200).json(metrics);
}
