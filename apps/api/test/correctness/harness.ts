import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { DateTime } from 'luxon';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { addMoney, parseMoney, subtractMoney } from '@fsms/shared';
import { createApp } from '../../src/app.ts';
import { mountRoutes } from '../../src/mount-routes.ts';
import { hashPassword } from '../../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../../src/modules/auth/session.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from '../app-security.ts';
import { startPostgres, type TestPostgres } from '../containers.ts';

export const ZONE = 'Africa/Johannesburg';
export const WEEK_STARTS_ON = 1;
export const PASSWORD = 'dev-fuel-slip';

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

export type Fuel = 'petrol' | 'diesel';

export type CorrectnessApp = {
  postgres: TestPostgres;
  pool: Pool;
  app: Express;
  financeCookie: string;
  driverA: string;
  driverB: string;
  vehicleA: string;
  vehicleB: string;
  close: () => Promise<void>;
};

export type SlipFact = {
  driverId: string;
  vehicleId: string | null;
  fuelType: Fuel;
  amount: string;
  slipAt: string;
  businessDate: string;
  voided: boolean;
};

export type TotalsFilter = {
  period: 'day' | 'week' | 'month';
  anchor: string;
  driverId: string | null;
  vehicleId: string | null;
  fuelType: Fuel | null;
  groupBy: 'none' | 'fuelType' | 'driver' | 'vehicle';
};

/**
 * WHY: the ledger string is rebuilt from integer cents. Number() and toFixed would
 * round a cent, and the API returns this same two-decimal text.
 */
export function centsToDecimal(cents: bigint): string {
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  const whole = absolute / 100n;
  const fraction = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

/**
 * WHY: a slip's business day is the Johannesburg date of slip_at. Reading the host
 * clock would move a 22:00Z slip onto the wrong day when the server zone changes.
 */
export function businessDateOf(slipAt: string): string {
  const day = DateTime.fromISO(slipAt, { zone: 'utc' }).setZone(ZONE).toISODate();
  if (day === null) {
    throw new Error(`Slip time is not a valid instant: ${slipAt}`);
  }
  return day;
}

function requireIso(day: DateTime, label: string): string {
  const iso = day.toISODate();
  if (iso === null) {
    throw new Error(`${label} is not a calendar date.`);
  }
  return iso;
}

/**
 * WHY: the API week follows WEEK_STARTS_ON, and PostgreSQL date_trunc('week') is Monday.
 * Luxon is given the Johannesburg zone so the expected range does not follow the host zone.
 */
export function periodBounds(
  period: TotalsFilter['period'],
  anchor: string,
  weekStartsOn = WEEK_STARTS_ON,
): { from: string; to: string } {
  const day = DateTime.fromISO(anchor, { zone: ZONE });
  if (!day.isValid) {
    throw new Error(`Anchor is not a calendar date: ${anchor}`);
  }
  if (period === 'day') {
    return { from: anchor, to: anchor };
  }
  if (period === 'month') {
    const start = day.startOf('month');
    return {
      from: requireIso(start, 'Month start'),
      to: requireIso(start.plus({ months: 1 }).minus({ days: 1 }), 'Month end'),
    };
  }
  const pgDow = day.weekday % 7;
  let shift: number;
  if (weekStartsOn === 1) {
    shift = day.weekday - 1;
  } else if (weekStartsOn === 0) {
    shift = pgDow;
  } else {
    shift = (pgDow - weekStartsOn + 7) % 7;
  }
  const from = day.minus({ days: shift });
  return {
    from: requireIso(from, 'Week start'),
    to: requireIso(from.plus({ days: 6 }), 'Week end'),
  };
}

function matches(slip: SlipFact, filter: TotalsFilter, from: string, to: string): boolean {
  if (slip.voided) {
    return false;
  }
  if (slip.businessDate < from || slip.businessDate > to) {
    return false;
  }
  if (filter.driverId !== null && slip.driverId !== filter.driverId) {
    return false;
  }
  if (filter.vehicleId !== null && slip.vehicleId !== filter.vehicleId) {
    return false;
  }
  if (filter.fuelType !== null && slip.fuelType !== filter.fuelType) {
    return false;
  }
  return true;
}

/**
 * WHY: the expected total is summed in integer cents from the rows the test inserted.
 * Asking the API for the total and then checking the API against itself would hide a wrong sum.
 */
export function expectedTotal(
  slips: readonly SlipFact[],
  filter: TotalsFilter,
): {
  amount: string;
  count: number;
  from: string;
  to: string;
} {
  const bounds = periodBounds(filter.period, filter.anchor);
  let cents = 0n;
  let count = 0;
  for (const slip of slips) {
    if (!matches(slip, filter, bounds.from, bounds.to)) {
      continue;
    }
    cents = addMoney(cents, parseMoney(slip.amount));
    count += 1;
  }
  return { amount: centsToDecimal(cents), count, from: bounds.from, to: bounds.to };
}

export function sumDecimalStrings(amounts: readonly string[]): string {
  let cents = 0n;
  for (const amount of amounts) {
    cents = addMoney(cents, parseMoney(amount));
  }
  return centsToDecimal(cents);
}

export function differenceDecimal(left: string, right: string): string {
  return centsToDecimal(subtractMoney(parseMoney(left), parseMoney(right)));
}

/**
 * WHY: a fixed seed makes a failed reconciliation repeatable. The generator only picks
 * indexes and cent counts. Money is still added as integer cents.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(random: () => number, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) {
    throw new Error('Cannot pick from an empty list.');
  }
  return item;
}

/**
 * WHY: each correctness file needs its own database copy, a finance session, and two
 * drivers. Sharing one app setup stops each spec from rebuilding login by hand.
 */
export async function openCorrectnessApp(): Promise<CorrectnessApp> {
  const passwordHash = await hashPassword(PASSWORD);
  const postgres = await startPostgres();
  const pool = new Pool({ connectionString: postgres.getConnectionUri() });
  const sessions = createSession(pool, settings);
  const app = createApp({
    db: pool,
    logger: pino({ level: 'silent' }),
    security: testSecurity,
    session: sessions.handle,
    mount: (expressApp) => {
      mountRoutes(expressApp, {
        db: pool,
        totpKey: TOTP_KEY,
        storage: unusedPhotoStorage,
        weekStartsOn: WEEK_STARTS_ON,
      });
    },
  });
  const driverA = await insertUser(
    pool,
    passwordHash,
    'Driver Correct A',
    'driver.correct.a@example.com',
    'driver',
  );
  const driverB = await insertUser(
    pool,
    passwordHash,
    'Driver Correct B',
    'driver.correct.b@example.com',
    'driver',
  );
  const financeId = await insertUser(
    pool,
    passwordHash,
    'Finance Correct',
    'finance.correct@example.com',
    'finance',
  );
  const vehicleA = await insertVehicle(pool, 'CA70001');
  const vehicleB = await insertVehicle(pool, 'CA70002');
  const financeCookie = await login(app, 'finance.correct@example.com', '203.0.113.70');
  await markMfaVerified(pool, financeId);
  return {
    postgres,
    pool,
    app,
    financeCookie,
    driverA,
    driverB,
    vehicleA,
    vehicleB,
    close: async () => {
      sessions.close();
      await pool.end();
      await postgres.stop();
    },
  };
}

async function insertUser(
  pool: Pool,
  passwordHash: string,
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

async function insertVehicle(pool: Pool, registration: string): Promise<string> {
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
  if (response.status !== 200) {
    throw new Error(`Login failed with status ${response.status}.`);
  }
  const header = response.headers['set-cookie'];
  const line = Array.isArray(header) ? header[0] : header;
  return (line ?? '').split(';')[0] ?? '';
}

async function markMfaVerified(pool: Pool, userId: string): Promise<void> {
  const updated = await pool.query(
    `UPDATE "session"
     SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
     WHERE sess->'user'->>'id' = $1`,
    [userId],
  );
  if ((updated.rowCount ?? 0) < 1) {
    throw new Error('Finance session was not marked MFA verified.');
  }
}

/**
 * WHY: 10,000 single inserts would spend the test budget on round trips. unnest writes
 * the batch in one statement, and the business-date trigger still fills each row.
 */
export async function insertSlipBatch(pool: Pool, slips: readonly SlipFact[]): Promise<void> {
  const batchSize = 500;
  for (let offset = 0; offset < slips.length; offset += batchSize) {
    const batch = slips.slice(offset, offset + batchSize);
    const photoKeys = batch.map(() => `correct/${randomUUID()}.jpg`);
    const checksums = batch.map(() => (randomUUID() + randomUUID()).replace(/-/g, ''));
    const keys = batch.map(() => randomUUID());
    await pool.query(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key, status, voided_at
       )
       SELECT driver_id, vehicle_id, fuel_type::fuel_type, amount::numeric, slip_at,
              photo_key, photo_checksum, 1200, idempotency_key, status::slip_status,
              CASE WHEN voided THEN now() ELSE NULL END
       FROM unnest(
         $1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::timestamptz[],
         $6::text[], $7::text[], $8::uuid[], $9::text[], $10::boolean[]
       ) AS row(
         driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
         idempotency_key, status, voided
       )`,
      [
        batch.map((slip) => slip.driverId),
        batch.map((slip) => slip.vehicleId),
        batch.map((slip) => slip.fuelType),
        batch.map((slip) => slip.amount),
        batch.map((slip) => slip.slipAt),
        photoKeys,
        checksums,
        keys,
        batch.map(() => 'submitted'),
        batch.map((slip) => slip.voided),
      ],
    );
  }
}

export async function readPeriod(
  app: Express,
  cookie: string,
  filter: TotalsFilter,
): Promise<{
  status: number;
  from: string;
  to: string;
  rows: Array<{ key: string; amount: string; count: number }>;
}> {
  const query = new URLSearchParams({
    period: filter.period,
    anchor: filter.anchor,
    groupBy: filter.groupBy,
  });
  if (filter.driverId !== null) {
    query.set('driverId', filter.driverId);
  }
  if (filter.vehicleId !== null) {
    query.set('vehicleId', filter.vehicleId);
  }
  if (filter.fuelType !== null) {
    query.set('fuelType', filter.fuelType);
  }
  const response = await request(app)
    .get(`/api/finance/totals?${query.toString()}`)
    .set('Origin', TEST_APP_ORIGIN)
    .set('Cookie', cookie);
  return {
    status: response.status,
    from: response.body.from,
    to: response.body.to,
    rows: response.body.rows ?? [],
  };
}

export async function readSeries(
  app: Express,
  cookie: string,
  from: string,
  to: string,
): Promise<Array<{ start: string; amount: string }>> {
  const response = await request(app)
    .get(`/api/finance/totals/series?granularity=day&from=${from}&to=${to}`)
    .set('Origin', TEST_APP_ORIGIN)
    .set('Cookie', cookie);
  if (response.status !== 200) {
    throw new Error(`Series request failed with status ${response.status}.`);
  }
  return response.body.points;
}
