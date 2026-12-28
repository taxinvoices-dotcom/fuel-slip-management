import { randomUUID } from 'node:crypto';
import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseMoney } from '@fsms/shared';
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

type Fuel = 'petrol' | 'diesel';

type Sample = {
  at: string;
  cents: bigint;
  fuel: Fuel;
  driver: 'a' | 'b';
  voided?: boolean;
  queried?: boolean;
};

const SAMPLES: Sample[] = [
  { at: '2026-12-01T21:59:00.000Z', cents: 1010n, fuel: 'petrol', driver: 'a' },
  { at: '2026-12-01T22:00:00.000Z', cents: 20n, fuel: 'diesel', driver: 'a' },
  { at: '2026-12-06T21:59:00.000Z', cents: 100n, fuel: 'petrol', driver: 'b' },
  { at: '2026-12-06T22:00:00.000Z', cents: 200n, fuel: 'diesel', driver: 'b' },
  { at: '2026-11-30T21:59:59.000Z', cents: 300n, fuel: 'petrol', driver: 'a' },
  { at: '2026-11-30T22:00:00.000Z', cents: 400n, fuel: 'diesel', driver: 'a' },
  { at: '2026-12-01T12:00:00.000Z', cents: 9900n, fuel: 'petrol', driver: 'a', voided: true },
  { at: '2026-12-03T08:00:00.000Z', cents: 550n, fuel: 'petrol', driver: 'b', queried: true },
];

describe('finance totals', () => {
  let postgres: TestPostgres;
  let pool: Pool;
  let mondayApp: Express;
  let sundayApp: Express;
  let closeMonday: (() => void) | undefined;
  let closeSunday: (() => void) | undefined;
  let passwordHash = '';
  let driverA = '';
  let driverB = '';
  let vehicleId = '';
  let financeCookie = '';
  let driverCookie = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    postgres = await startPostgres();
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    mondayApp = buildApp(1, (close) => {
      closeMonday = close;
    });
    sundayApp = buildApp(0, (close) => {
      closeSunday = close;
    });
    driverA = await insertUser('Driver A', 'driver.totals.a@example.com', 'driver');
    driverB = await insertUser('Driver B', 'driver.totals.b@example.com', 'driver');
    await insertUser('Finance Totals', 'finance.totals@example.com', 'finance');
    vehicleId = await insertVehicle('CA30001');
    financeCookie = await login(mondayApp, 'finance.totals@example.com', '203.0.113.40');
    driverCookie = await login(mondayApp, 'driver.totals.a@example.com', '203.0.113.41');
    const financeId = await pool.query<{ id: string }>(
      `SELECT id FROM users WHERE email = 'finance.totals@example.com'`,
    );
    await markMfaVerified(financeId.rows[0]?.id ?? '');
    for (const sample of SAMPLES) {
      const stored = await insertSlip(sample);
      expect(stored).toBe(businessDate(sample.at));
    }
  }, 180_000);

  afterAll(async () => {
    closeMonday?.();
    closeSunday?.();
    await pool?.end();
    await postgres?.stop();
  });

  it('counts the awkward Johannesburg boundaries and excludes a voided slip', async () => {
    const day = await period(mondayApp, 'day', '2026-12-01', 'none');
    expect(day.body).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-01',
      label: 'Tue 1 Dec',
      rows: [row('all', 'All', expected({ from: '2026-12-01', to: '2026-12-01' }))],
    });
    expect(day.body.rows[0].amount).toBe('14.10');

    const nextDay = await period(mondayApp, 'day', '2026-12-02', 'none');
    expect(nextDay.body.rows[0].amount).toBe('0.20');

    const november = await period(mondayApp, 'month', '2026-11-15', 'none');
    expect(november.body).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(november.body.rows[0].amount).toBe('3.00');

    const december = await period(mondayApp, 'month', '2026-12-15', 'none');
    expect(december.body.rows[0]).toEqual(
      row('all', 'All', expected({ from: '2026-12-01', to: '2026-12-31' })),
    );
    expect(december.body.rows[0].amount).toBe('22.80');
    expect(december.body.rows[0].queriedAmount).toBe('5.50');

    const mondayWeek = await period(mondayApp, 'week', '2026-12-03', 'none');
    expect(mondayWeek.body.from).toBe('2026-11-30');
    expect(mondayWeek.body.to).toBe('2026-12-06');
    expect(mondayWeek.body.label).toBe('Mon 30 Nov to Sun 6 Dec');
    expect(mondayWeek.body.rows[0]).toEqual(
      row('all', 'All', expected({ from: '2026-11-30', to: '2026-12-06' })),
    );
    expect(mondayWeek.body.rows[0].amount).toBe('23.80');

    const sundayWeek = await period(sundayApp, 'week', '2026-12-03', 'none');
    expect(sundayWeek.body.from).toBe('2026-11-29');
    expect(sundayWeek.body.to).toBe('2026-12-05');
    expect(sundayWeek.body.label).toBe('Sun 29 Nov to Sat 5 Dec');
    expect(sundayWeek.body.rows[0].amount).toBe('22.80');

    const sundayOf = await period(sundayApp, 'week', '2026-12-06', 'none');
    expect(sundayOf.body.from).toBe('2026-12-06');
    expect(sundayOf.body.to).toBe('2026-12-12');
    expect(sundayOf.body.rows[0].amount).toBe('3.00');

    const fuels = await period(mondayApp, 'month', '2026-12-15', 'fuelType');
    const fuelSum = fuels.body.rows.reduce(
      (total: bigint, item: MoneyRow) => total + parseMoney(item.amount),
      0n,
    );
    expect(fuelSum).toBe(parseMoney(december.body.rows[0].amount));
    expect(fuels.body.rows.map((item: MoneyRow) => item.amount).sort()).toEqual(['16.60', '6.20']);

    const onlyA = await period(mondayApp, 'day', '2026-12-01', 'none', { driverId: driverA });
    expect(onlyA.body.rows[0].amount).toBe('14.10');
    const onlyB = await period(mondayApp, 'day', '2026-12-01', 'none', { driverId: driverB });
    expect(onlyB.body.rows[0].amount).toBe('0.00');
    expect(onlyB.body.rows[0].count).toBe(0);

    const petrol = await period(mondayApp, 'month', '2026-12-15', 'none', { fuelType: 'petrol' });
    expect(petrol.body.rows[0].amount).toBe('16.60');
    const diesel = await period(mondayApp, 'month', '2026-12-15', 'none', { fuelType: 'diesel' });
    expect(diesel.body.rows[0].amount).toBe('6.20');
    const otherVehicle = await insertVehicle('CA30002');
    const otherSlip = await pool.query<{ id: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key
       )
       VALUES ($1, $2, 'petrol', 9.00, '2025-01-16T10:00:00.000Z', $3, $4, 1200, $5)
       RETURNING id::text`,
      [
        driverA,
        otherVehicle,
        `totals/${randomUUID()}.jpg`,
        (randomUUID() + randomUUID()).replace(/-/g, ''),
        randomUUID(),
      ],
    );
    const otherSlipId = otherSlip.rows[0]?.id;
    expect(otherSlipId).toEqual(expect.any(String));
    try {
      const filtered = await period(mondayApp, 'day', '2025-01-16', 'none', { vehicleId });
      expect(filtered.body.rows[0].amount).toBe('0.00');
      const otherOnly = await period(mondayApp, 'day', '2025-01-16', 'none', {
        vehicleId: otherVehicle,
      });
      expect(otherOnly.body.rows[0].amount).toBe('9.00');
    } finally {
      await pool.query(`DELETE FROM fuel_slips WHERE id = $1`, [otherSlipId]);
    }

    const empty = await period(mondayApp, 'day', '2020-01-01', 'none');
    expect(empty.body.rows[0].amount).toBe('0.00');
    expect(empty.body.rows[0].count).toBe(0);
    expect(empty.body.rows[0].queriedAmount).toBe('0.00');

    const summary = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(summary.status).toBe(200);
    expect(summary.body.zone).toBe('Africa/Johannesburg');
    expect(summary.body.weekStartsOn).toBe(1);
    for (const name of ['today', 'week', 'month'] as const) {
      const window = summary.body[name] as {
        from: string;
        to: string;
        amount: string;
        queriedAmount: string;
      };
      const wanted = expected({ from: window.from, to: window.to });
      expect(window.amount).toBe(wanted.amount);
      expect(window.queriedAmount).toBe(wanted.queriedAmount);
    }
  });

  it('rejects a client total and a range longer than 400 days', async () => {
    const rejected = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .query({ total: '10.00' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(rejected.status).toBe(400);

    const driver = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(driver.status).toBe(403);

    const tooLong = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({
        granularity: 'day',
        from: '2024-01-01',
        to: isoDate(Date.UTC(2024, 0, 1) + 400 * 86_400_000),
      })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.message).toBe('Choose a range of 400 days or fewer.');

    const allowed = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({
        granularity: 'month',
        from: '2024-01-01',
        to: isoDate(Date.UTC(2024, 0, 1) + 399 * 86_400_000),
      })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(allowed.status).toBe(200);
    expect(allowed.body.points.length).toBeGreaterThan(0);

    const backwards = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'day', from: '2026-12-07', to: '2026-12-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(backwards.status).toBe(400);
    expect(backwards.body.error.message).toBe('The end date is before the start date.');
    expect(backwards.body.error.code).toBe('VALIDATION');

    const sameDay = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'day', from: '2026-12-01', to: '2026-12-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(sameDay.status).toBe(200);
    expect(sameDay.body.points).toHaveLength(1);

    const badSeries = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'year', from: '2026-12-01', to: '2026-12-02' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badSeries.status).toBe(400);
    expect(badSeries.body.error.code).toBe('VALIDATION');
    expect(badSeries.body.error.message).toBe('The totals query is not valid.');

    const badDay = await request(mondayApp)
      .get('/api/finance/totals')
      .query({ period: 'day', anchor: '2026-02-31' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badDay.status).toBe(400);
    expect(badDay.body.error.message).toBe('The totals query is not valid.');
    expect(badDay.body.error.code).toBe('VALIDATION');

    const repeated = await request(mondayApp)
      .get('/api/finance/totals')
      .query({ period: ['day', 'week'], anchor: '2026-12-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(repeated.status).toBe(400);
  });

  it('adds seven days to the week and fuel groups to the overall total', async () => {
    const week = await period(mondayApp, 'week', '2026-10-07', 'none');
    expect(week.body.from).toBe(weekContaining('2026-10-07', 1).from);
    expect(week.body.to).toBe(weekContaining('2026-10-07', 1).to);
    const days = eachDate(week.body.from, week.body.to);
    expect(days).toHaveLength(7);
    const random = lcg(20261217);
    const created: Sample[] = [];
    for (const date of days) {
      for (let index = 0; index < 3; index += 1) {
        const sample: Sample = {
          at: `${date}T10:00:00.000Z`,
          cents: 100n + BigInt(Math.floor(random() * 4000)),
          fuel: random() < 0.5 ? 'petrol' : 'diesel',
          driver: random() < 0.5 ? 'a' : 'b',
          queried: index === 0 && date === days[0],
        };
        created.push(sample);
        await insertSlip(sample);
      }
    }
    await insertSlip({
      at: `${days[0]}T11:00:00.000Z`,
      cents: 7777n,
      fuel: 'diesel',
      driver: 'a',
      voided: true,
    });

    let daySum = 0n;
    let queriedSum = 0n;
    for (const date of days) {
      const response = await period(mondayApp, 'day', date, 'none');
      daySum += parseMoney(response.body.rows[0].amount);
      queriedSum += parseMoney(response.body.rows[0].queriedAmount);
    }
    const again = await period(mondayApp, 'week', '2026-10-07', 'none');
    expect(parseMoney(again.body.rows[0].amount)).toBe(daySum);
    expect(parseMoney(again.body.rows[0].queriedAmount)).toBe(queriedSum);
    expect(daySum).toBe(created.reduce((total, sample) => total + sample.cents, 0n));

    const grouped = await period(mondayApp, 'week', '2026-10-07', 'fuelType');
    const groupedSum = grouped.body.rows.reduce(
      (total: bigint, item: MoneyRow) => total + parseMoney(item.amount),
      0n,
    );
    expect(groupedSum).toBe(daySum);

    const series = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'day', from: week.body.from, to: week.body.to })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(series.status).toBe(200);
    expect(series.body.points).toHaveLength(7);
    const seriesSum = series.body.points.reduce(
      (total: bigint, point: { amount: string }) => total + parseMoney(point.amount),
      0n,
    );
    expect(seriesSum).toBe(daySum);
  });

  it('returns week and month series and an empty driver group', async () => {
    const weekSeries = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'week', from: '2026-11-30', to: '2026-12-06' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(weekSeries.status).toBe(200);
    expect(weekSeries.body.points.length).toBeGreaterThan(0);

    const monthSeries = await request(mondayApp)
      .get('/api/finance/totals/series')
      .query({ granularity: 'month', from: '2026-11-01', to: '2026-12-31' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(monthSeries.status).toBe(200);
    expect(monthSeries.body.points.length).toBeGreaterThan(0);

    const emptyDrivers = await request(mondayApp)
      .get('/api/finance/totals')
      .query({ period: 'day', anchor: '2020-01-02', groupBy: 'driver' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(emptyDrivers.status).toBe(200);
    expect(emptyDrivers.body.rows).toEqual([]);

    const vehicles = await request(mondayApp)
      .get('/api/finance/totals')
      .query({ period: 'month', anchor: '2026-12-15', groupBy: 'vehicle' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(vehicles.status).toBe(200);

    const invalid = await request(mondayApp)
      .get('/api/finance/totals')
      .query({ period: 'day', anchor: '2026-02-31' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(invalid.status).toBe(400);

    const repeated = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .query('driverId=one&driverId=two')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(repeated.status).toBe(400);

    const blank = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .query({ driverId: '', vehicleId: '', fuelType: '' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(blank.status).toBe(200);

    const unassigned = await pool.query<{ id: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key, status
       )
       VALUES ($1, NULL, 'petrol', 12.00, '2025-01-15T10:00:00.000Z', $2, $3, 1200, $4, 'submitted')
       RETURNING id::text`,
      [
        driverA,
        `totals/${randomUUID()}.jpg`,
        (randomUUID() + randomUUID()).replace(/-/g, ''),
        randomUUID(),
      ],
    );
    const unassignedId = unassigned.rows[0]?.id;
    expect(unassignedId).toEqual(expect.any(String));
    try {
      const grouped = await request(mondayApp)
        .get('/api/finance/totals')
        .query({ period: 'day', anchor: '2025-01-15', groupBy: 'vehicle' })
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', financeCookie);
      expect(grouped.status).toBe(200);
      // WHY: a slip with no vehicle is still spend. The vehicle group keeps that amount
      // under the unassigned key, so the groups still add up to the day total.
      expect(grouped.body.rows).toEqual([
        expect.objectContaining({
          key: 'unassigned',
          label: 'unassigned',
          amount: '12.00',
          count: 1,
        }),
      ]);
    } finally {
      await pool.query(`DELETE FROM fuel_slips WHERE id = $1`, [unassignedId]);
    }
  });

  it('lets an admin read totals and groups a day that has slips', async () => {
    const adminId = await insertUser('Admin Totals', 'admin.totals@example.com', 'admin');
    const adminCookie = await login(mondayApp, 'admin.totals@example.com', '203.0.113.42');
    await markMfaVerified(adminId);

    const summary = await request(mondayApp)
      .get('/api/finance/totals/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(summary.status).toBe(200);

    const periodResponse = await request(mondayApp)
      .get('/api/finance/totals')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie)
      .query({ period: 'day', anchor: '2026-12-01' });
    expect(periodResponse.status).toBe(200);
    expect(periodResponse.body.groupBy).toBe('none');

    const series = await request(mondayApp)
      .get('/api/finance/totals/series')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie)
      .query({ granularity: 'day', from: '2026-12-01', to: '2026-12-01' });
    expect(series.status).toBe(200);

    const drivers = await period(mondayApp, 'day', '2026-12-01', 'driver');
    expect(drivers.body.rows.map((item: { label: string }) => item.label)).toEqual(['Driver A']);
    expect(drivers.body.rows[0].amount).toBe('14.10');

    const vehicles = await period(mondayApp, 'day', '2026-12-01', 'vehicle');
    expect(vehicles.body.rows.map((item: { label: string }) => item.label)).toEqual(['CA30001']);
    expect(vehicles.body.rows[0].amount).toBe('14.10');
  });

  it('lists active drivers and vehicles for the finance filters', async () => {
    const response = await request(mondayApp)
      .get('/api/finance/filters')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(response.status).toBe(200);
    expect(response.body.drivers).toEqual(
      expect.arrayContaining([
        { id: driverA, name: 'Driver A' },
        { id: driverB, name: 'Driver B' },
      ]),
    );
    expect(response.body.vehicles).toEqual(
      expect.arrayContaining([{ id: vehicleId, registration: 'CA30001' }]),
    );
    expect(JSON.stringify(response.body)).not.toContain('@example.com');
    const driver = await request(mondayApp)
      .get('/api/finance/filters')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(driver.status).toBe(403);
  });

  function buildApp(weekStartsOn: number, capture: (close: () => void) => void): Express {
    const sessions = createSession(pool, settings);
    capture(() => {
      sessions.close();
    });
    return createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, {
          db: pool,
          totpKey: TOTP_KEY,
          storage: unusedPhotoStorage,
          weekStartsOn,
        });
      },
    });
  }

  async function insertUser(
    name: string,
    email: string,
    role: 'driver' | 'finance' | 'admin',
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

  async function login(app: Express, email: string, ip: string): Promise<string> {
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

  async function insertSlip(sample: Sample): Promise<string> {
    const driverId = sample.driver === 'a' ? driverA : driverB;
    const inserted = await pool.query<{ id: string; business_date: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key, status
       )
       VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, 1200, $8, $9)
       RETURNING id::text, business_date::text`,
      [
        driverId,
        vehicleId,
        sample.fuel,
        decimal(sample.cents),
        sample.at,
        `totals/${randomUUID()}.jpg`,
        (randomUUID() + randomUUID()).replace(/-/g, ''),
        randomUUID(),
        sample.queried ? 'queried' : 'submitted',
      ],
    );
    const date = inserted.rows[0]?.business_date;
    if (date === undefined) {
      throw new Error('slip insert returned no business date');
    }
    if (sample.voided) {
      await pool.query(`UPDATE fuel_slips SET voided_at = now() WHERE id = $1`, [
        inserted.rows[0]?.id,
      ]);
    }
    return date;
  }

  async function period(
    app: Express,
    name: 'day' | 'week' | 'month',
    anchor: string,
    groupBy: 'none' | 'fuelType' | 'driver' | 'vehicle',
    extra: { driverId?: string; vehicleId?: string; fuelType?: Fuel } = {},
  ) {
    const response = await request(app)
      .get('/api/finance/totals')
      .query({ period: name, anchor, groupBy, ...extra })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(response.status).toBe(200);
    return response as typeof response & {
      body: {
        from: string;
        to: string;
        label: string;
        rows: {
          key: string;
          label: string;
          amount: string;
          count: number;
          queriedAmount: string;
        }[];
      };
    };
  }
});

type MoneyRow = { amount: string };

function expected(window: { from: string; to: string }): {
  amount: string;
  count: number;
  queriedAmount: string;
} {
  let amount = 0n;
  let queried = 0n;
  let count = 0;
  for (const sample of SAMPLES) {
    if (sample.voided) {
      continue;
    }
    const date = businessDate(sample.at);
    if (date < window.from || date > window.to) {
      continue;
    }
    amount += sample.cents;
    count += 1;
    if (sample.queried) {
      queried += sample.cents;
    }
  }
  return { amount: decimal(amount), count, queriedAmount: decimal(queried) };
}

function row(
  key: string,
  label: string,
  values: { amount: string; count: number; queriedAmount: string },
): { key: string; label: string; amount: string; count: number; queriedAmount: string } {
  return { key, label, ...values };
}

function businessDate(at: string): string {
  return new Date(Date.parse(at) + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function decimal(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}

function weekContaining(iso: string, weekStartsOn: number): { from: string; to: string } {
  const [year, month, day] = iso.split('-').map(Number);
  const utc = new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1));
  const delta = (utc.getUTCDay() - weekStartsOn + 7) % 7;
  const start = new Date(utc);
  start.setUTCDate(start.getUTCDate() - delta);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 6);
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

function eachDate(from: string, to: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor.getTime() <= end.getTime()) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function isoDate(utcMs: number): string {
  return new Date(utcMs).toISOString().slice(0, 10);
}

function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
