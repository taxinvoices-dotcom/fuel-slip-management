import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { clearPeriodInflight, readPeriodOnce } from '../src/modules/totals/coalesce.ts';
import { rangeLabel } from '../src/modules/totals/range.ts';

const input = {
  period: 'day' as const,
  anchor: '2026-12-01',
  groupBy: 'none' as const,
  weekStartsOn: 1,
  driverId: null,
  vehicleId: null,
  fuelType: null,
};

function delayedPool(onQuery: () => void): Pool {
  return {
    query: async () => {
      onQuery();
      await new Promise((resolve) => {
        setTimeout(resolve, 30);
      });
      return {
        rows: [
          {
            from_date: '2026-12-01',
            to_date: '2026-12-01',
            group_key: 'all',
            label: 'All',
            amount: '14.10',
            count: 2,
            queried_amount: '0.00',
          },
        ],
      };
    },
  } as unknown as Pool;
}

describe('totals coalescing', () => {
  afterEach(() => {
    clearPeriodInflight();
  });

  it('runs one SUM when two identical day totals overlap', async () => {
    let queries = 0;
    const db = delayedPool(() => {
      queries += 1;
    });
    const [first, second] = await Promise.all([
      readPeriodOnce(db, input, rangeLabel),
      readPeriodOnce(db, input, rangeLabel),
    ]);
    expect(queries).toBe(1);
    expect(first.rows[0]?.amount).toBe('14.10');
    expect(second.rows[0]?.amount).toBe('14.10');
  });

  it('sums again after the in-flight query has finished', async () => {
    let queries = 0;
    const db = delayedPool(() => {
      queries += 1;
    });
    await readPeriodOnce(db, input, rangeLabel);
    await readPeriodOnce(db, input, rangeLabel);
    expect(queries).toBe(2);
  });

  it('does not share a day total with a different anchor', async () => {
    let queries = 0;
    const db = delayedPool(() => {
      queries += 1;
    });
    await Promise.all([
      readPeriodOnce(db, input, rangeLabel),
      readPeriodOnce(db, { ...input, anchor: '2026-12-02' }, rangeLabel),
    ]);
    expect(queries).toBe(2);
  });
});
