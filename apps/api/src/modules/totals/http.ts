import type { Request, Response, Router } from 'express';
import { Router as createRouter } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { route } from '../../middleware/authz.ts';
import { requestId } from '../auth/audit-request.ts';
import { errorBody } from '../../lib/errors.ts';
import { readPeriodOnce } from './coalesce.ts';
import { readSeries, readSummary, type TotalsFilter } from './queries.ts';
import { inclusiveDayCount, isIsoDate, MAX_SERIES_DAYS, rangeLabel } from './range.ts';

const optionalId = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().uuid().optional(),
);

const optionalFuel = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.enum(['petrol', 'diesel']).optional(),
);

const summarySchema = z
  .object({
    driverId: optionalId,
    vehicleId: optionalId,
    fuelType: optionalFuel,
  })
  .strict();

const periodSchema = z
  .object({
    period: z.enum(['day', 'week', 'month']),
    anchor: z.string().refine(isIsoDate),
    groupBy: z.enum(['none', 'fuelType', 'driver', 'vehicle']).optional(),
    driverId: optionalId,
    vehicleId: optionalId,
    fuelType: optionalFuel,
  })
  .strict();

const seriesSchema = z
  .object({
    granularity: z.enum(['day', 'week', 'month']),
    from: z.string().refine(isIsoDate),
    to: z.string().refine(isIsoDate),
    driverId: optionalId,
    vehicleId: optionalId,
    fuelType: optionalFuel,
  })
  .strict()
  .refine((value) => value.from <= value.to, { message: 'order' })
  .refine((value) => inclusiveDayCount(value.from, value.to) <= MAX_SERIES_DAYS, {
    message: 'span',
  });

/**
 * WHY: finance and admin read the totals. The amounts are sums in SQL, so this router never
 * adds money and never accepts a total from the query string. Unknown keys are rejected.
 */
export function createTotalsRouter(deps: { db: Pool; weekStartsOn: number }): Router {
  const router = createRouter();
  const { db, weekStartsOn } = deps;

  route(router, 'get', '/totals/summary', { roles: ['finance', 'admin'] }, db, (req, res, next) => {
    const parsed = summarySchema.safeParse(readStrings(req));
    if (!parsed.success) {
      sendInvalid(res);
      return;
    }
    readSummary(db, filters(parsed.data), weekStartsOn, rangeLabel)
      .then((summary) => {
        res.status(200).json(summary);
      })
      .catch(next);
  });

  route(router, 'get', '/totals', { roles: ['finance', 'admin'] }, db, (req, res, next) => {
    const parsed = periodSchema.safeParse(readStrings(req));
    if (!parsed.success) {
      sendInvalid(res);
      return;
    }
    readPeriodOnce(
      db,
      {
        ...filters(parsed.data),
        period: parsed.data.period,
        anchor: parsed.data.anchor,
        groupBy: parsed.data.groupBy ?? 'none',
        weekStartsOn,
      },
      rangeLabel,
    )
      .then((period) => {
        res.status(200).json(period);
      })
      .catch(next);
  });

  route(router, 'get', '/totals/series', { roles: ['finance', 'admin'] }, db, (req, res, next) => {
    const parsed = seriesSchema.safeParse(readStrings(req));
    if (!parsed.success) {
      const message = parsed.error.issues.some((issue) => issue.message === 'span')
        ? 'Choose a range of 400 days or fewer.'
        : parsed.error.issues.some((issue) => issue.message === 'order')
          ? 'The end date is before the start date.'
          : 'The totals query is not valid.';
      res.status(400).json(errorBody('VALIDATION', message, requestId(res)));
      return;
    }
    readSeries(db, {
      ...filters(parsed.data),
      granularity: parsed.data.granularity,
      from: parsed.data.from,
      to: parsed.data.to,
      weekStartsOn,
    })
      .then((series) => {
        res.status(200).json(series);
      })
      .catch(next);
  });

  return router;
}

function filters(value: {
  driverId?: string;
  vehicleId?: string;
  fuelType?: 'petrol' | 'diesel';
}): TotalsFilter {
  return {
    driverId: value.driverId ?? null,
    vehicleId: value.vehicleId ?? null,
    fuelType: value.fuelType ?? null,
  };
}

function readStrings(req: Request): Record<string, string> | undefined {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.query)) {
    if (typeof value !== 'string') {
      return undefined;
    }
    values[key] = value;
  }
  return values;
}

function sendInvalid(res: Response): void {
  res.status(400).json(errorBody('VALIDATION', 'The totals query is not valid.', requestId(res)));
}
