import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  businessDateOf,
  centsToDecimal,
  expectedTotal,
  insertSlipBatch,
  mulberry32,
  openCorrectnessApp,
  pick,
  readPeriod,
  type CorrectnessApp,
  type Fuel,
  type SlipFact,
  type TotalsFilter,
} from './harness.ts';
import { parseMoney } from '@fsms/shared';

const SLIP_COUNT = 10_000;
const FILTER_COUNT = 200;
const SEED = 20261228;

const BOUNDARY_TIMES = [
  '2024-02-28T22:00:00.000Z',
  '2024-02-29T10:00:00.000Z',
  '2024-02-29T21:59:59.000Z',
  '2024-02-29T22:00:00.000Z',
  '2025-02-28T21:59:59.000Z',
  '2025-02-28T22:00:00.000Z',
  '2026-01-31T21:59:59.000Z',
  '2026-01-31T22:00:00.000Z',
  '2026-03-01T21:59:59.000Z',
  '2026-03-01T22:00:00.000Z',
  '2026-12-06T21:59:59.000Z',
  '2026-12-06T22:00:00.000Z',
  '2026-12-07T21:59:59.000Z',
  '2026-12-07T22:00:00.000Z',
];

describe('totals reconciliation', () => {
  let runtime: CorrectnessApp;
  let slips: SlipFact[] = [];

  beforeAll(async () => {
    runtime = await openCorrectnessApp();
    slips = buildSlips(runtime);
    await insertSlipBatch(runtime.pool, slips);
    const stored = await runtime.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM fuel_slips`,
    );
    expect(stored.rows[0]?.count).toBe(String(SLIP_COUNT));
  }, 180_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('matches 200 independent totals against 10000 slips', async () => {
    const random = mulberry32(SEED + 1);
    const anchors = slips.map((slip) => slip.businessDate);
    let differences = 0;
    for (let index = 0; index < FILTER_COUNT; index += 1) {
      const filter = randomFilter(random, runtime, anchors);
      const expected = expectedTotal(slips, filter);
      const actual = await readPeriod(runtime.app, runtime.financeCookie, filter);
      expect(actual.status).toBe(200);
      const row = actual.rows[0];
      const same =
        actual.from === expected.from &&
        actual.to === expected.to &&
        row?.amount === expected.amount &&
        row?.count === expected.count;
      if (!same) {
        differences += 1;
      }
      expect(actual.from).toBe(expected.from);
      expect(actual.to).toBe(expected.to);
      expect(row?.amount).toBe(expected.amount);
      expect(row?.count).toBe(expected.count);
    }
    const line = `correctness reconciliation: slips=${SLIP_COUNT} filters=${FILTER_COUNT} differences=${differences}`;
    console.log(line);
    expect(line).toBe('correctness reconciliation: slips=10000 filters=200 differences=0');
  }, 180_000);
});

/**
 * WHY: the sample has to include the Johannesburg boundaries the totals can get wrong.
 * Random times alone can miss 21:59:59Z, a Sunday night, a month end, and 29 February.
 */
function buildSlips(runtime: CorrectnessApp): SlipFact[] {
  const random = mulberry32(SEED);
  const drivers = [runtime.driverA, runtime.driverB];
  const vehicles = [runtime.vehicleA, runtime.vehicleB, null];
  const fuels: Fuel[] = ['petrol', 'diesel'];
  const slips: SlipFact[] = [];
  for (let index = 0; index < SLIP_COUNT; index += 1) {
    const slipAt = index < BOUNDARY_TIMES.length ? BOUNDARY_TIMES[index]! : randomInstant(random);
    const cents = BigInt(1 + Math.floor(random() * 200_000));
    slips.push({
      driverId: pick(random, drivers),
      vehicleId: pick(random, vehicles),
      fuelType: pick(random, fuels),
      amount: centsToDecimal(cents),
      slipAt,
      businessDate: businessDateOf(slipAt),
      voided: random() < 0.03,
    });
  }
  // WHY: a voided slip is still a stored row. The reconciliation has to prove the total leaves it out.
  expect(slips.some((slip) => slip.voided)).toBe(true);
  expect(slips.every((slip) => parseMoney(slip.amount) > 0n)).toBe(true);
  return slips;
}

function randomInstant(random: () => number): string {
  const start = Date.parse('2024-01-01T00:00:00.000Z');
  const end = Date.parse('2026-12-31T21:59:59.000Z');
  const at = start + Math.floor(random() * (end - start));
  return new Date(at).toISOString();
}

function randomFilter(
  random: () => number,
  runtime: CorrectnessApp,
  anchors: readonly string[],
): TotalsFilter {
  const periods: TotalsFilter['period'][] = ['day', 'week', 'month'];
  const fuels: Array<Fuel | null> = [null, 'petrol', 'diesel'];
  const drivers: Array<string | null> = [null, runtime.driverA, runtime.driverB];
  const vehicles: Array<string | null> = [null, runtime.vehicleA, runtime.vehicleB];
  return {
    period: pick(random, periods),
    anchor: pick(random, anchors),
    driverId: pick(random, drivers),
    vehicleId: pick(random, vehicles),
    fuelType: pick(random, fuels),
    groupBy: 'none',
  };
}
