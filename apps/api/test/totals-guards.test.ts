import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { readPeriod, readSummary } from '../src/modules/totals/queries.ts';
import { rangeLabel } from '../src/modules/totals/range.ts';

/**
 * WHY: the summary and period queries always return a bounds row. A mutant can delete the
 * guard that throws when that row is missing, and the HTTP tests never see that path.
 * A pool that returns no rows is the only way to run the guard.
 */
function emptyPool(rowsForCall: unknown[][]): Pool {
  let call = 0;
  return {
    query: async () => {
      const rows = rowsForCall[call] ?? [];
      call += 1;
      return { rows };
    },
  } as unknown as Pool;
}

describe('totals query guards', () => {
  it('throws when the summary query returns no row', async () => {
    await expect(
      readSummary(
        emptyPool([[]]),
        { driverId: null, vehicleId: null, fuelType: null },
        1,
        rangeLabel,
      ),
    ).rejects.toThrow('Summary totals returned no row.');
  });

  it('throws when the period bounds query returns no row', async () => {
    await expect(
      readPeriod(
        emptyPool([[], []]),
        {
          driverId: null,
          vehicleId: null,
          fuelType: null,
          period: 'day',
          anchor: '2026-12-01',
          groupBy: 'driver',
          weekStartsOn: 1,
        },
        rangeLabel,
      ),
    ).rejects.toThrow('Period bounds returned no row.');
  });

  it('drops a period row whose label is missing', async () => {
    const period = await readPeriod(
      emptyPool([
        [
          {
            key: 'driver-1',
            label: null,
            from_date: '2026-12-01',
            to_date: '2026-12-01',
            amount: '1.00',
            count: 1,
            queried_amount: '0.00',
          },
        ],
      ]),
      {
        driverId: null,
        vehicleId: null,
        fuelType: null,
        period: 'day',
        anchor: '2026-12-01',
        groupBy: 'driver',
        weekStartsOn: 1,
      },
      rangeLabel,
    );
    expect(period.rows).toEqual([]);
  });
});
