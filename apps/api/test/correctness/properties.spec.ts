import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMoney, money, parseMoney, subtractMoney } from '@fsms/shared';
import {
  businessDateOf,
  centsToDecimal,
  expectedTotal,
  insertSlipBatch,
  mulberry32,
  openCorrectnessApp,
  periodBounds,
  pick,
  readPeriod,
  readSeries,
  sumDecimalStrings,
  type CorrectnessApp,
  type Fuel,
  type SlipFact,
} from './harness.ts';

describe('totals and money properties', () => {
  let runtime: CorrectnessApp;
  let slips: SlipFact[] = [];
  let cases = 0;

  beforeAll(async () => {
    runtime = await openCorrectnessApp();
    slips = sampleSlips(runtime);
    await insertSlipBatch(runtime.pool, slips);
  }, 180_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('keeps week, group, void, and order totals consistent', async () => {
    const anchors = [...new Set(slips.map((slip) => slip.businessDate))];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...anchors), async (anchor) => {
        const week = periodBounds('week', anchor);
        const days = await readSeries(runtime.app, runtime.financeCookie, week.from, week.to);
        const weekTotal = await readPeriod(runtime.app, runtime.financeCookie, {
          period: 'week',
          anchor,
          driverId: null,
          vehicleId: null,
          fuelType: null,
          groupBy: 'none',
        });
        expect(days).toHaveLength(7);
        expect(sumDecimalStrings(days.map((day) => day.amount))).toBe(weekTotal.rows[0]?.amount);

        for (const groupBy of ['fuelType', 'driver', 'vehicle'] as const) {
          const grouped = await readPeriod(runtime.app, runtime.financeCookie, {
            period: 'week',
            anchor,
            driverId: null,
            vehicleId: null,
            fuelType: null,
            groupBy,
          });
          expect(sumDecimalStrings(grouped.rows.map((row) => row.amount))).toBe(
            weekTotal.rows[0]?.amount,
          );
        }
        cases += 1;
      }),
      { numRuns: 12 },
    );

    const before = await readPeriod(runtime.app, runtime.financeCookie, {
      period: 'day',
      anchor: '2026-06-15',
      driverId: null,
      vehicleId: null,
      fuelType: null,
      groupBy: 'none',
    });
    const added = await runtime.pool.query<{ id: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key
       )
       VALUES ($1, $2, 'petrol', '18.40', '2026-06-15T10:00:00.000Z', $3, $4, 1200, $5)
       RETURNING id::text`,
      [
        runtime.driverA,
        runtime.vehicleA,
        `correct/void-${runtime.driverA}.jpg`,
        'a'.repeat(64),
        '11111111-1111-4111-8111-111111111111',
      ],
    );
    const slipId = added.rows[0]?.id;
    expect(slipId).toBeDefined();
    const during = await readPeriod(runtime.app, runtime.financeCookie, {
      period: 'day',
      anchor: '2026-06-15',
      driverId: null,
      vehicleId: null,
      fuelType: null,
      groupBy: 'none',
    });
    expect(during.rows[0]?.amount).not.toBe(before.rows[0]?.amount);
    await runtime.pool.query(`UPDATE fuel_slips SET voided_at = now() WHERE id = $1`, [slipId]);
    const after = await readPeriod(runtime.app, runtime.financeCookie, {
      period: 'day',
      anchor: '2026-06-15',
      driverId: null,
      vehicleId: null,
      fuelType: null,
      groupBy: 'none',
    });
    expect(after.rows[0]?.amount).toBe(before.rows[0]?.amount);
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    cases += 1;

    const firstOrder = await insertOrdered(runtime, ['4.10', '7.25', '1.05'], false);
    const secondOrder = await insertOrdered(runtime, ['4.10', '7.25', '1.05'], true);
    expect(secondOrder).toBe(firstOrder);
    cases += 1;

    console.log(`correctness properties: cases=${cases}`);
    expect(cases).toBeGreaterThan(0);
  }, 180_000);

  it('round-trips money add, subtract, and parse', () => {
    const amount = fc
      .tuple(fc.integer({ min: 0, max: 9_999_999 }), fc.integer({ min: 0, max: 99 }))
      .map(([whole, fraction]) => `${whole}.${fraction.toString().padStart(2, '0')}`);
    let moneyCases = 0;
    fc.assert(
      fc.property(amount, amount, (left, right) => {
        const leftCents = money.parse(left);
        const rightCents = money.parse(right);
        expect(subtractMoney(addMoney(leftCents, rightCents), rightCents)).toBe(leftCents);
        expect(addMoney(subtractMoney(leftCents, rightCents), rightCents)).toBe(leftCents);
        // WHY: money.format is the display string with the currency sign. The ledger
        // round-trip is the two-decimal string rebuilt from the same integer cents.
        expect(centsToDecimal(parseMoney(left))).toBe(left);
        expect(money.format(leftCents)).toBe(displayAmount(leftCents));
        moneyCases += 1;
      }),
      { numRuns: 80 },
    );
    console.log(`correctness money properties: cases=${moneyCases}`);
    expect(moneyCases).toBe(80);
  });
});

function displayAmount(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}R ${whole.toString()}.${fraction}`;
}

function sampleSlips(runtime: CorrectnessApp): SlipFact[] {
  const random = mulberry32(77);
  const drivers = [runtime.driverA, runtime.driverB];
  const vehicles = [runtime.vehicleA, runtime.vehicleB, null];
  const fuels: Fuel[] = ['petrol', 'diesel'];
  const slips: SlipFact[] = [];
  for (let index = 0; index < 80; index += 1) {
    const day = 1 + (index % 28);
    const slipAt = `2026-05-${day.toString().padStart(2, '0')}T${index % 2 === 0 ? '10:00:00.000Z' : '22:00:00.000Z'}`;
    const cents = BigInt(100 + Math.floor(random() * 50_000));
    slips.push({
      driverId: pick(random, drivers),
      vehicleId: pick(random, vehicles),
      fuelType: pick(random, fuels),
      amount: centsToDecimal(cents),
      slipAt,
      businessDate: businessDateOf(slipAt),
      voided: index % 17 === 0,
    });
  }
  return slips;
}

/**
 * WHY: a total is a sum, so the insert order must not change it. The two orders use
 * different days so the first insert can stay in the table and the second can be compared.
 */
async function insertOrdered(
  runtime: CorrectnessApp,
  amounts: readonly string[],
  reverse: boolean,
): Promise<string> {
  const ordered = reverse ? [...amounts].reverse() : [...amounts];
  const day = reverse ? '2026-07-02' : '2026-07-01';
  for (const [index, amount] of ordered.entries()) {
    await runtime.pool.query(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key
       )
       VALUES ($1, $2, 'diesel', $3::numeric, $4, $5, $6, 1200, $7)`,
      [
        runtime.driverB,
        runtime.vehicleB,
        amount,
        `${day}T08:00:00.000Z`,
        `correct/order-${day}-${index}.jpg`,
        `${reverse ? 'b' : 'c'}${index}`.padEnd(64, 'd'),
        crypto.randomUUID(),
      ],
    );
  }
  const total = await readPeriod(runtime.app, runtime.financeCookie, {
    period: 'day',
    anchor: day,
    driverId: runtime.driverB,
    vehicleId: null,
    fuelType: 'diesel',
    groupBy: 'none',
  });
  const expected = expectedTotal(
    ordered.map((amount) => ({
      driverId: runtime.driverB,
      vehicleId: runtime.vehicleB,
      fuelType: 'diesel' as const,
      amount,
      slipAt: `${day}T08:00:00.000Z`,
      businessDate: day,
      voided: false,
    })),
    {
      period: 'day',
      anchor: day,
      driverId: runtime.driverB,
      vehicleId: null,
      fuelType: 'diesel',
      groupBy: 'none',
    },
  );
  expect(total.rows[0]?.amount).toBe(expected.amount);
  return total.rows[0]?.amount ?? '';
}
