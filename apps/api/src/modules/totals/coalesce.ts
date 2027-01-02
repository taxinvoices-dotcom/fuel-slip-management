import type { Pool } from 'pg';
import { readPeriod, type PeriodTotals, type TotalsFilter } from './queries.ts';

type PeriodInput = TotalsFilter & {
  period: PeriodTotals['period'];
  anchor: string;
  groupBy: PeriodTotals['groupBy'];
  weekStartsOn: number;
};

const inflight = new Map<string, Promise<PeriodTotals>>();

/**
 * WHY: 100 finance readers ask for the same day total at the same moment. Running that SUM
 * once per reader fills the pool while every waiter wants the same saved rows. Sharing the
 * in-flight query still computes the total in the database. The map drops the promise when
 * the query finishes, so the next request sums the rows again and no total is stored.
 */
export function readPeriodOnce(
  db: Pool,
  input: PeriodInput,
  label: (from: string, to: string) => string,
): Promise<PeriodTotals> {
  const key = periodKey(input);
  const existing = inflight.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const pending = readPeriod(db, input, label).finally(() => {
    if (inflight.get(key) === pending) {
      inflight.delete(key);
    }
  });
  inflight.set(key, pending);
  return pending;
}

/**
 * WHY: the key is the query the screen asked for. Two different days must not share one SUM,
 * and a driver filter must not reuse the company total.
 */
export function periodKey(input: PeriodInput): string {
  return [
    input.period,
    input.anchor,
    input.groupBy,
    String(input.weekStartsOn),
    input.driverId ?? '',
    input.vehicleId ?? '',
    input.fuelType ?? '',
  ].join('|');
}

/** Test helper. A leftover in-flight promise would make the next case share the wrong SUM. */
export function clearPeriodInflight(): void {
  inflight.clear();
}
