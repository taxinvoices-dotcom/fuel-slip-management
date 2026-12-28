import { randomUUID } from 'node:crypto';
import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
const HOUR = 60 * 60 * 1000;

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * HOUR,
};

type Summary = {
  baselineType: string;
  baselineDate: string | null;
  baselineAmount: string;
  topUpsSinceBaseline: string;
  topUpCount: number;
  slipsSinceBaseline: string;
  slipCount: number;
  remaining: string;
  overdrawn: boolean;
};

describe('engen credit', () => {
  let postgres: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSessions: (() => void) | undefined;
  let passwordHash = '';
  let driverId = '';
  let financeId = '';
  let vehicleId = '';
  let financeCookie = '';
  let driverCookie = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    postgres = await startPostgres();
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    const sessions = createSession(pool, settings);
    closeSessions = () => {
      sessions.close();
    };
    app = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey: TOTP_KEY, storage: unusedPhotoStorage });
      },
    });
    driverId = await insertUser('Driver Credit', 'driver.credit@example.com', 'driver');
    financeId = await insertUser('Finance Credit', 'finance.credit@example.com', 'finance');
    vehicleId = await insertVehicle('CA40001');
    financeCookie = await login('finance.credit@example.com', '203.0.113.50');
    driverCookie = await login('driver.credit@example.com', '203.0.113.51');
    await markMfaVerified(financeId);
  }, 180_000);

  afterAll(async () => {
    closeSessions?.();
    await pool?.end();
    await postgres?.stop();
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM engen_credit`);
    await pool.query(`DELETE FROM fuel_slips WHERE photo_key LIKE 'credit/%'`);
  });

  it('returns zero when nothing has been recorded, and does not subtract slips', async () => {
    await insertSlip('2026-12-01', 8000n);
    const summary = await readSummary();
    expect(summary).toEqual({
      baselineType: 'none',
      baselineDate: null,
      baselineAmount: '0.00',
      topUpsSinceBaseline: '0.00',
      topUpCount: 0,
      slipsSinceBaseline: '0.00',
      slipCount: 0,
      remaining: '0.00',
      overdrawn: false,
    });
    expect(summary.remaining).toBe(worked({ baseline: 0n, topUps: [], slips: [] }));
  });

  it('keeps the worked example of 10000 plus 5000 minus 1234.50 and 800', async () => {
    await postCredit({ type: 'balance', amount: '10000.00', effectiveFrom: '2026-12-01' });
    await postCredit({ type: 'top_up', amount: '5000.00', effectiveFrom: '2026-12-03' });
    await insertSlip('2026-11-30', 99900n);
    await insertSlip('2026-12-01', 123450n);
    await insertSlip('2026-12-04', 80000n);
    await insertSlip('2026-12-02', 5000n, true);

    const summary = await readSummary();
    expect(summary.baselineType).toBe('balance');
    expect(summary.baselineDate).toBe('2026-12-01');
    expect(summary.baselineAmount).toBe('10000.00');
    expect(summary.topUpsSinceBaseline).toBe('5000.00');
    expect(summary.topUpCount).toBe(1);
    expect(summary.slipsSinceBaseline).toBe('2034.50');
    expect(summary.slipCount).toBe(2);
    expect(summary.remaining).toBe('12965.50');
    expect(summary.overdrawn).toBe(false);
    expect(summary.remaining).toBe(
      worked({ baseline: 1000000n, topUps: [500000n], slips: [123450n, 80000n] }),
    );
  });

  it('uses only the later snapshot, then the earlier one after that snapshot is voided', async () => {
    const earlier = await postCredit({
      type: 'balance',
      amount: '1000.00',
      effectiveFrom: '2026-12-01',
    });
    const later = await postCredit({
      type: 'balance',
      amount: '4000.00',
      effectiveFrom: '2026-12-10',
    });
    await postCredit({ type: 'top_up', amount: '75.00', effectiveFrom: '2026-12-01' });
    await postCredit({ type: 'top_up', amount: '250.00', effectiveFrom: '2026-12-02' });
    await postCredit({ type: 'top_up', amount: '100.00', effectiveFrom: '2026-12-11' });
    await insertSlip('2026-12-05', 4000n);
    await insertSlip('2026-12-12', 1550n);

    const current = await readSummary();
    expect(current.baselineDate).toBe('2026-12-10');
    expect(current.baselineAmount).toBe('4000.00');
    expect(current.topUpsSinceBaseline).toBe('100.00');
    expect(current.topUpCount).toBe(1);
    expect(current.slipsSinceBaseline).toBe('15.50');
    expect(current.slipCount).toBe(1);
    expect(current.remaining).toBe('4084.50');
    expect(current.remaining).toBe(worked({ baseline: 400000n, topUps: [10000n], slips: [1550n] }));

    const listed = await request(app)
      .get('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(listed.status).toBe(200);
    expect(
      listed.body.entries.map((entry: { effectiveFrom: string }) => entry.effectiveFrom),
    ).toEqual(['2026-12-11', '2026-12-10', '2026-12-02', '2026-12-01', '2026-12-01']);
    expect(listed.body.entries[1].id).toBe(later.id);

    const voided = await request(app)
      .post(`/api/finance/credit/${later.id}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'The later snapshot was entered against the wrong statement.' });
    expect(voided.status).toBe(200);
    expect(voided.body.voidedAt).toEqual(expect.any(String));

    const fallen = await readSummary();
    expect(fallen.baselineDate).toBe('2026-12-01');
    expect(fallen.baselineAmount).toBe('1000.00');
    expect(fallen.topUpsSinceBaseline).toBe('350.00');
    expect(fallen.topUpCount).toBe(2);
    expect(fallen.slipsSinceBaseline).toBe('55.50');
    expect(fallen.slipCount).toBe(2);
    expect(fallen.remaining).toBe('1294.50');
    expect(fallen.remaining).toBe(
      worked({ baseline: 100000n, topUps: [25000n, 10000n], slips: [4000n, 1550n] }),
    );
    expect(fallen.baselineType).toBe('balance');

    const stillThere = await pool.query<{ id: string }>(
      `SELECT id FROM engen_credit WHERE id = $1`,
      [later.id],
    );
    expect(stillThere.rowCount).toBe(1);
    const again = await request(app)
      .post(`/api/finance/credit/${later.id}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'Trying the void a second time.' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_VOIDED');
    expect(again.body.error.message).toBe('That credit entry is already voided.');

    const audit = await pool.query<{
      action: string;
      actor_id: string;
      actor_role: string;
      entity_type: string;
      before: { amount?: string } | null;
      after: { voidedAt: string | null };
      reason: string | null;
    }>(
      `SELECT action, actor_id, actor_role, entity_type, before, after, reason
       FROM audit_log
       WHERE entity_id = $1
       ORDER BY id`,
      [later.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['credit_recorded', 'credit_voided']);
    expect(audit.rows.map((row) => row.entity_type)).toEqual(['engen_credit', 'engen_credit']);
    expect(audit.rows.every((row) => row.actor_role === 'finance')).toBe(true);
    expect(audit.rows.every((row) => row.actor_id === financeId)).toBe(true);
    expect(audit.rows[0]?.before).toBeNull();
    expect(audit.rows[0]?.after.voidedAt).toBeNull();
    expect(audit.rows[1]?.before?.amount).toBe('4000.00');
    expect(audit.rows[1]?.after.voidedAt).toEqual(expect.any(String));
    expect(audit.rows[1]?.reason).toBe(
      'The later snapshot was entered against the wrong statement.',
    );
    expect(earlier.id).not.toBe(later.id);
  });

  it('does not add a top-up that falls on the snapshot date', async () => {
    await postCredit({ type: 'balance', amount: '10000.00', effectiveFrom: '2026-12-01' });
    await postCredit({ type: 'top_up', amount: '500.00', effectiveFrom: '2026-12-01' });
    await postCredit({ type: 'top_up', amount: '200.00', effectiveFrom: '2026-12-02' });
    const summary = await readSummary();
    expect(summary.topUpsSinceBaseline).toBe('200.00');
    expect(summary.topUpCount).toBe(1);
    expect(summary.remaining).toBe('10200.00');
    expect(summary.remaining).toBe(worked({ baseline: 1000000n, topUps: [20000n], slips: [] }));
  });

  it('starts from the earliest top-up when there is no snapshot', async () => {
    await postCredit({ type: 'top_up', amount: '500.00', effectiveFrom: '2026-12-03' });
    await postCredit({ type: 'top_up', amount: '100.00', effectiveFrom: '2026-12-05' });
    await insertSlip('2026-12-02', 1000n);
    await insertSlip('2026-12-03', 4000n);
    const summary = await readSummary();
    expect(summary.baselineType).toBe('top_up');
    expect(summary.baselineDate).toBe('2026-12-03');
    expect(summary.baselineAmount).toBe('0.00');
    expect(summary.topUpsSinceBaseline).toBe('600.00');
    expect(summary.topUpCount).toBe(2);
    expect(summary.slipsSinceBaseline).toBe('40.00');
    expect(summary.remaining).toBe('560.00');
    expect(summary.remaining).toBe(
      worked({ baseline: 0n, topUps: [50000n, 10000n], slips: [4000n] }),
    );
  });

  it('flags a negative remaining as overdrawn', async () => {
    await postCredit({ type: 'balance', amount: '100.00', effectiveFrom: '2026-12-01' });
    await insertSlip('2026-12-02', 25000n);
    const summary = await readSummary();
    expect(summary.remaining).toBe('-150.00');
    expect(summary.overdrawn).toBe(true);
    expect(summary.remaining).toBe(worked({ baseline: 10000n, topUps: [], slips: [25000n] }));
  });

  it('rejects a bad entry and hides the ledger from a driver', async () => {
    const unknown = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '10.00', effectiveFrom: '2026-12-01', total: '10.00' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe('VALIDATION');
    expect(unknown.body.error.message).toBe('The credit entry is not valid.');

    const zero = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '0.00', effectiveFrom: '2026-12-01' });
    expect(zero.status).toBe(400);
    expect(zero.body.error.code).toBe('VALIDATION');
    expect(zero.body.error.message).toBe('A top-up has to be more than zero.');

    const zeroBalance = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '0.00', effectiveFrom: '2026-12-07' });
    expect(zeroBalance.status).toBe(201);
    expect(zeroBalance.body.amount).toBe('0.00');

    const negative = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '-1.00', effectiveFrom: '2026-12-01' });
    expect(negative.status).toBe(400);
    expect(negative.body.error.code).toBe('VALIDATION');
    expect(negative.body.error.message).toBe('A credit amount cannot be negative.');

    const hidden = await request(app)
      .get('/api/finance/credit/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(hidden.status).toBe(403);
  });

  it('rejects an impossible date, a bad amount, and a void that cannot apply', async () => {
    const badDate = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: '2026-02-31' });
    expect(badDate.status).toBe(400);
    expect(badDate.body.error.code).toBe('VALIDATION');
    expect(badDate.body.error.message).toBe('The credit entry is not valid.');

    const shortDay = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: '2026-12-1' });
    expect(shortDay.status).toBe(400);

    const prefixed = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: 'x2026-12-01' });
    expect(prefixed.status).toBe(400);

    const yearZero = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: '0000-01-01' });
    expect(yearZero.status).toBe(400);

    const notLeap = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: '2026-02-29' });
    expect(notLeap.status).toBe(400);

    const leap = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '1.00', effectiveFrom: '2024-02-29' });
    expect(leap.status).toBe(201);

    const badShape = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '10.00', effectiveFrom: '01-12-2026' });
    expect(badShape.status).toBe(400);

    const badAmount = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '10.555', effectiveFrom: '2026-12-01' });
    expect(badAmount.status).toBe(400);
    expect(badAmount.body.error.code).toBe('VALIDATION');
    expect(badAmount.body.error.message).toBe(
      'Enter the amount in rands and cents, such as 10000.00.',
    );

    const noted = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({
        type: 'top_up',
        amount: '25.00',
        effectiveFrom: '2026-12-05',
        note: '  Paid at the depot  ',
      });
    expect(noted.status).toBe(201);
    expect(noted.body.note).toBe('Paid at the depot');
    expect(noted.body.amount).toBe('25.00');

    const cents = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '10.05', effectiveFrom: '2026-12-08' });
    expect(cents.status).toBe(201);
    expect(cents.body.amount).toBe('10.05');

    const blankNote = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'balance', amount: '0.00', effectiveFrom: '2026-12-06', note: '' });
    expect(blankNote.status).toBe(201);
    expect(blankNote.body.note).toBeNull();

    const badId = await request(app)
      .post('/api/finance/credit/not-a-uuid/void')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'No such row.' });
    expect(badId.status).toBe(400);
    expect(badId.body.error.code).toBe('VALIDATION');
    expect(badId.body.error.message).toBe('The void request is not valid.');

    const blankReason = await request(app)
      .post(`/api/finance/credit/${noted.body.id}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: '   ' });
    expect(blankReason.status).toBe(400);

    const missing = await request(app)
      .post('/api/finance/credit/11111111-1111-4111-8111-111111111111/void')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'No such row.' });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect(missing.body.error.message).toBe('That credit entry was not found.');
  });

  async function insertUser(
    name: string,
    email: string,
    role: 'driver' | 'finance',
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, true, false)
       RETURNING id`,
      [name, email, role, passwordHash],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) {
      throw new Error('user insert returned no id');
    }
    return id;
  }

  async function insertVehicle(registration: string): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO vehicles (registration) VALUES ($1) RETURNING id`,
      [registration],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) {
      throw new Error('vehicle insert returned no id');
    }
    return id;
  }

  async function login(email: string, ip: string): Promise<string> {
    const response = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', ip)
      .send({ email, password: PASSWORD });
    expect(response.status).toBe(200);
    const header = response.headers['set-cookie'];
    const line = Array.isArray(header) ? header[0] : header;
    return (line ?? '').split(';')[0] ?? '';
  }

  async function markMfaVerified(userId: string): Promise<void> {
    const updated = await pool.query(
      `UPDATE "session"
       SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
       WHERE sess->'user'->>'id' = $1`,
      [userId],
    );
    expect(updated.rowCount).toBeGreaterThan(0);
  }

  async function insertSlip(date: string, cents: bigint, voided = false): Promise<void> {
    const inserted = await pool.query<{ business_date: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key
       )
       VALUES ($1, $2, 'petrol', $3::numeric, $4, $5, $6, 1200, $7)
       RETURNING business_date::text`,
      [
        driverId,
        vehicleId,
        decimal(cents),
        `${date}T10:00:00.000Z`,
        `credit/${randomUUID()}.jpg`,
        (randomUUID() + randomUUID()).replace(/-/g, ''),
        randomUUID(),
      ],
    );
    expect(inserted.rows[0]?.business_date).toBe(date);
    if (voided) {
      await pool.query(
        `UPDATE fuel_slips SET voided_at = now() WHERE photo_key LIKE 'credit/%' AND amount = $1::numeric`,
        [decimal(cents)],
      );
    }
  }

  async function postCredit(body: {
    type: 'top_up' | 'balance';
    amount: string;
    effectiveFrom: string;
  }): Promise<{ id: string }> {
    const response = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send(body);
    expect(response.status).toBe(201);
    expect(response.body.amount).toBe(body.amount);
    expect(response.body.effectiveFrom).toBe(body.effectiveFrom);
    return { id: response.body.id as string };
  }

  async function readSummary(): Promise<Summary> {
    const response = await request(app)
      .get('/api/finance/credit/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(response.status).toBe(200);
    return response.body as Summary;
  }
});

function worked(parts: { baseline: bigint; topUps: bigint[]; slips: bigint[] }): string {
  const topUps = parts.topUps.reduce((sum, cents) => sum + cents, 0n);
  const slips = parts.slips.reduce((sum, cents) => sum + cents, 0n);
  return decimal(parts.baseline + topUps - slips);
}

function decimal(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  return `${negative ? '-' : ''}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, '0')}`;
}
