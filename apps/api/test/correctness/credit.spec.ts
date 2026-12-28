import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMoney, parseMoney, subtractMoney } from '@fsms/shared';
import { TEST_APP_ORIGIN } from '../app-security.ts';
import request from 'supertest';
import { centsToDecimal, mulberry32, openCorrectnessApp, type CorrectnessApp } from './harness.ts';

type CreditFact = {
  id: string;
  type: 'top_up' | 'balance';
  amount: string;
  effectiveFrom: string;
  createdAt: string;
  voided: boolean;
};

type SlipSpend = {
  businessDate: string;
  amount: string;
  voided: boolean;
};

describe('engen credit correctness', () => {
  let runtime: CorrectnessApp;
  let cases = 0;

  beforeAll(async () => {
    runtime = await openCorrectnessApp();
  }, 180_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('matches the six worked credit examples', async () => {
    await clearLedger();

    const first = await record('balance', '10000.00', '2026-12-01');
    await record('top_up', '5000.00', '2026-12-03');
    await insertSpend('2026-12-02T08:00:00.000Z', '1234.50');
    await insertSpend('2026-12-04T08:00:00.000Z', '800.00');
    await expectSummary('12965.50', false);
    cases += 1;

    const later = await record('balance', '2000.00', '2026-12-10');
    await record('top_up', '500.00', '2026-12-11');
    await insertSpend('2026-12-12T08:00:00.000Z', '100.00');
    await expectSummary('2400.00', false);
    cases += 1;

    await voidEntry(later);
    // WHY: the later snapshot is voided, so the 1 Dec balance is the baseline again.
    // Top-ups after that date are added, and slips from that date are subtracted.
    await expectIndependent();
    cases += 1;

    await clearLedger();
    await record('balance', '10000.00', '2026-12-01');
    await record('top_up', '500.00', '2026-12-01');
    await insertSpend('2026-12-01T08:00:00.000Z', '100.00');
    await expectSummary('9900.00', false);
    cases += 1;

    await clearLedger();
    await insertSpend('2026-12-01T08:00:00.000Z', '40.00');
    await expectSummary('0.00', false);
    cases += 1;

    await clearLedger();
    await record('balance', '100.00', '2026-12-01');
    await insertSpend('2026-12-02T08:00:00.000Z', '250.00');
    await expectSummary('-150.00', true);
    cases += 1;

    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    console.log(`correctness credit examples: cases=${cases}`);
    expect(cases).toBeGreaterThanOrEqual(6);
  }, 180_000);

  it('matches random top-ups, snapshots, and slips to an independent calculation', async () => {
    const random = mulberry32(4242);
    for (let sequence = 0; sequence < 24; sequence += 1) {
      await clearLedger();
      const steps = 1 + Math.floor(random() * 6);
      for (let step = 0; step < steps; step += 1) {
        const day = `2026-11-${(1 + Math.floor(random() * 20)).toString().padStart(2, '0')}`;
        if (random() < 0.35) {
          await record('balance', centsToDecimal(BigInt(Math.floor(random() * 50_000))), day);
        } else if (random() < 0.7) {
          await record('top_up', centsToDecimal(BigInt(1 + Math.floor(random() * 20_000))), day);
        } else {
          await insertSpend(
            `${day}T09:00:00.000Z`,
            centsToDecimal(BigInt(1 + Math.floor(random() * 8_000))),
          );
        }
      }
      await expectIndependent();
      cases += 1;
    }
    console.log(`correctness credit sequences: cases=${cases}`);
    // WHY: Vitest shuffles tests, so the six worked examples may run after this one.
    // Counting only this loop still fails if a sequence was skipped. The examples test
    // asserts its own six cases.
    expect(cases).toBeGreaterThanOrEqual(24);
  }, 180_000);

  async function clearLedger(): Promise<void> {
    await runtime.pool.query(`DELETE FROM engen_credit`);
    await runtime.pool.query(`DELETE FROM fuel_slips`);
  }

  async function record(
    type: 'top_up' | 'balance',
    amount: string,
    effectiveFrom: string,
  ): Promise<string> {
    const response = await request(runtime.app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', runtime.financeCookie)
      .send({ type, amount, effectiveFrom });
    expect(response.status).toBe(201);
    return response.body.id as string;
  }

  async function voidEntry(id: string): Promise<void> {
    const response = await request(runtime.app)
      .post(`/api/finance/credit/${id}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', runtime.financeCookie)
      .send({ reason: 'Entered on the wrong day' });
    expect(response.status).toBe(200);
  }

  async function insertSpend(slipAt: string, amount: string): Promise<void> {
    await runtime.pool.query(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key
       )
       VALUES ($1, $2, 'petrol', $3::numeric, $4, $5, $6, 1200, $7)`,
      [
        runtime.driverA,
        runtime.vehicleA,
        amount,
        slipAt,
        `correct/credit-${crypto.randomUUID()}.jpg`,
        crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, ''),
        crypto.randomUUID(),
      ],
    );
  }

  async function expectSummary(remaining: string, overdrawn: boolean): Promise<void> {
    const response = await request(runtime.app)
      .get('/api/finance/credit/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', runtime.financeCookie);
    expect(response.status).toBe(200);
    expect(response.body.remaining).toBe(remaining);
    expect(response.body.overdrawn).toBe(overdrawn);
    await expectIndependent();
  }

  async function expectIndependent(): Promise<void> {
    const response = await request(runtime.app)
      .get('/api/finance/credit/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', runtime.financeCookie);
    expect(response.status).toBe(200);
    const expected = independentSummary(await loadCredits(), await loadSlips());
    expect(response.body.remaining).toBe(expected.remaining);
    expect(response.body.overdrawn).toBe(expected.overdrawn);
    expect(response.body.baselineDate).toBe(expected.baselineDate);
    expect(response.body.topUpsSinceBaseline).toBe(expected.topUps);
    expect(response.body.slipsSinceBaseline).toBe(expected.slips);
  }

  async function loadCredits(): Promise<CreditFact[]> {
    const result = await runtime.pool.query<{
      id: string;
      type: 'top_up' | 'balance';
      amount: string;
      effective_from: string;
      created_at: Date;
      voided_at: Date | null;
    }>(
      `SELECT id::text, type, trim(to_char(amount, 'FM999999999990.00')) AS amount,
              effective_from::text, created_at, voided_at
       FROM engen_credit`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      type: row.type,
      amount: row.amount,
      effectiveFrom: row.effective_from,
      createdAt: row.created_at.toISOString(),
      voided: row.voided_at !== null,
    }));
  }

  async function loadSlips(): Promise<SlipSpend[]> {
    const result = await runtime.pool.query<{
      business_date: string;
      amount: string;
      voided_at: Date | null;
    }>(
      `SELECT business_date::text, trim(to_char(amount, 'FM999999999990.00')) AS amount, voided_at
       FROM fuel_slips`,
    );
    return result.rows.map((row) => ({
      businessDate: row.business_date,
      amount: row.amount,
      voided: row.voided_at !== null,
    }));
  }
});

/**
 * WHY: the expected remaining credit is rebuilt from the ledger rows with integer cents.
 * Copying the SQL would let the same mistake pass in both the query and the test.
 */
function independentSummary(
  entries: readonly CreditFact[],
  slips: readonly SlipSpend[],
): {
  remaining: string;
  overdrawn: boolean;
  baselineDate: string | null;
  topUps: string;
  slips: string;
} {
  const live = entries.filter((entry) => !entry.voided);
  const balances = live
    .filter((entry) => entry.type === 'balance')
    .sort((left, right) => {
      if (left.effectiveFrom !== right.effectiveFrom) {
        return left.effectiveFrom < right.effectiveFrom ? 1 : -1;
      }
      return left.createdAt < right.createdAt ? 1 : -1;
    });
  const topUps = live.filter((entry) => entry.type === 'top_up');
  const latest = balances[0];
  let baselineType: 'balance' | 'top_up' | 'none' = 'none';
  let baselineDate: string | null = null;
  let baselineAmount = 0n;
  if (latest !== undefined) {
    baselineType = 'balance';
    baselineDate = latest.effectiveFrom;
    baselineAmount = parseMoney(latest.amount);
  } else if (topUps.length > 0) {
    baselineType = 'top_up';
    baselineDate = topUps.map((entry) => entry.effectiveFrom).sort()[0] ?? null;
  }
  let topUpCents = 0n;
  let slipCents = 0n;
  if (baselineDate !== null) {
    for (const entry of topUps) {
      const counts =
        baselineType === 'balance'
          ? entry.effectiveFrom > baselineDate
          : entry.effectiveFrom >= baselineDate;
      if (counts) {
        topUpCents = addMoney(topUpCents, parseMoney(entry.amount));
      }
    }
    for (const slip of slips) {
      if (!slip.voided && slip.businessDate >= baselineDate) {
        slipCents = addMoney(slipCents, parseMoney(slip.amount));
      }
    }
  }
  const remaining = subtractMoney(addMoney(baselineAmount, topUpCents), slipCents);
  return {
    remaining: centsToDecimal(remaining),
    overdrawn: remaining < 0n,
    baselineDate,
    topUps: centsToDecimal(topUpCents),
    slips: centsToDecimal(slipCents),
  };
}
