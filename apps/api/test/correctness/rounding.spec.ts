import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MoneyError, parseMoney } from '@fsms/shared';
import request from 'supertest';
import { TEST_APP_ORIGIN } from '../app-security.ts';
import { openCorrectnessApp, type CorrectnessApp } from './harness.ts';

const REJECTED = ['0.005', '0.015', '1e-7'];

describe('amount rounding', () => {
  let runtime: CorrectnessApp;

  beforeAll(async () => {
    runtime = await openCorrectnessApp();
  }, 180_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('rejects amounts that are not whole cents', async () => {
    let cases = 0;
    for (const amount of REJECTED) {
      expect(() => parseMoney(amount)).toThrow(MoneyError);
      const response = await request(runtime.app)
        .post('/api/finance/credit')
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', runtime.financeCookie)
        .send({ type: 'top_up', amount, effectiveFrom: '2026-12-01' });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION');
      cases += 1;
    }
    const stored = await runtime.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM engen_credit`,
    );
    expect(stored.rows[0]?.count).toBe('0');
    console.log(`correctness rounding: cases=${cases} stored=0`);
    expect(cases).toBe(REJECTED.length);
  });
});
