import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
const HOUR = 60 * 60 * 1000;
const LONG = 'a'.repeat(10_000);
const RTL = 'Name\u202Eevil';
const EMOJI = 'Name\u{1F600}';
const COMBINING = 'e\u0301';
const NUL = 'bad\u0000';
const BAD_UUID = 'not-a-uuid';
const OK_UUID = '11111111-1111-4111-8111-111111111111';

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * HOUR,
};

type Role = 'public' | 'driver' | 'finance' | 'admin';
type Method = 'get' | 'post' | 'patch';

type Case = {
  name: string;
  method: Method;
  path: string;
  role: Role;
  query?: Record<string, string | string[]>;
  body?: unknown;
  fields?: Record<string, string>;
};

type Target = {
  method: Method;
  path: string;
  role: Role;
  valid?: Record<string, unknown>;
  textKey?: string;
};

const targets: Target[] = [
  { method: 'get', path: '/healthz', role: 'public' },
  { method: 'get', path: '/readyz', role: 'public' },
  { method: 'get', path: '/metrics', role: 'public' },
  { method: 'get', path: '/api/openapi.json', role: 'public' },
  {
    method: 'post',
    path: '/api/auth/login',
    role: 'public',
    valid: { email: 'nobody@dev.example', password: PASSWORD },
    textKey: 'password',
  },
  { method: 'post', path: '/api/auth/logout', role: 'driver', valid: {} },
  { method: 'get', path: '/api/auth/me', role: 'driver' },
  {
    method: 'post',
    path: '/api/auth/change-password',
    role: 'driver',
    valid: { currentPassword: PASSWORD, newPassword: 'fleet-route-42' },
    textKey: 'newPassword',
  },
  { method: 'post', path: '/api/auth/mfa/setup', role: 'finance', valid: {} },
  {
    method: 'post',
    path: '/api/auth/mfa/verify',
    role: 'finance',
    valid: { code: '123456' },
    textKey: 'code',
  },
  {
    method: 'post',
    path: '/api/auth/mfa/challenge',
    role: 'finance',
    valid: { code: '123456' },
    textKey: 'code',
  },
  {
    method: 'post',
    path: '/api/auth/mfa/reset',
    role: 'admin',
    valid: { userId: OK_UUID },
  },
  { method: 'get', path: '/api/admin/users', role: 'admin' },
  {
    method: 'post',
    path: '/api/admin/users',
    role: 'admin',
    valid: { name: 'New Person', email: 'new.person@dev.example', role: 'driver' },
    textKey: 'name',
  },
  {
    method: 'patch',
    path: `/api/admin/users/${OK_UUID}`,
    role: 'admin',
    valid: { name: 'New Person' },
    textKey: 'name',
  },
  { method: 'post', path: `/api/admin/users/${OK_UUID}/disable`, role: 'admin', valid: {} },
  { method: 'post', path: `/api/admin/users/${OK_UUID}/enable`, role: 'admin', valid: {} },
  { method: 'post', path: `/api/admin/users/${OK_UUID}/reset-password`, role: 'admin', valid: {} },
  { method: 'post', path: `/api/admin/users/${OK_UUID}/reset-mfa`, role: 'admin', valid: {} },
  { method: 'get', path: '/api/admin/vehicles', role: 'admin' },
  {
    method: 'post',
    path: '/api/admin/vehicles',
    role: 'admin',
    valid: { registration: 'CA 999-999' },
    textKey: 'registration',
  },
  {
    method: 'patch',
    path: `/api/admin/vehicles/${OK_UUID}`,
    role: 'admin',
    valid: { registration: 'CA 999-999' },
    textKey: 'registration',
  },
  { method: 'post', path: `/api/admin/vehicles/${OK_UUID}/deactivate`, role: 'admin', valid: {} },
  { method: 'get', path: '/api/admin/audit', role: 'admin' },
  { method: 'get', path: '/api/admin/audit/1', role: 'admin' },
  { method: 'get', path: '/api/vehicles/active', role: 'driver' },
  { method: 'get', path: '/api/finance/alerts/summary', role: 'finance' },
  { method: 'get', path: '/api/finance/alerts/metrics', role: 'finance' },
  { method: 'get', path: '/api/finance/filters', role: 'finance' },
  { method: 'get', path: '/api/finance/totals/summary', role: 'finance' },
  { method: 'get', path: '/api/finance/totals', role: 'finance' },
  { method: 'get', path: '/api/finance/totals/series', role: 'finance' },
  {
    method: 'post',
    path: '/api/finance/credit',
    role: 'finance',
    valid: { type: 'top_up', amount: '10.00', effectiveFrom: '2026-12-01' },
    textKey: 'amount',
  },
  { method: 'get', path: '/api/finance/credit/summary', role: 'finance' },
  { method: 'get', path: '/api/finance/credit', role: 'finance' },
  {
    method: 'post',
    path: `/api/finance/credit/${OK_UUID}/void`,
    role: 'finance',
    valid: { reason: 'Entered on the wrong day.' },
    textKey: 'reason',
  },
  { method: 'get', path: '/api/finance/export', role: 'finance' },
  { method: 'get', path: '/api/finance/slips', role: 'finance' },
  { method: 'get', path: `/api/finance/slips/${OK_UUID}/photo-url`, role: 'finance' },
  { method: 'get', path: `/api/finance/slips/${OK_UUID}/history`, role: 'finance' },
  { method: 'get', path: `/api/finance/slips/${OK_UUID}`, role: 'finance' },
  {
    method: 'post',
    path: `/api/finance/slips/${OK_UUID}/status`,
    role: 'finance',
    valid: { status: 'verified', expectedVersion: 1 },
    textKey: 'note',
  },
  {
    method: 'patch',
    path: `/api/finance/slips/${OK_UUID}`,
    role: 'finance',
    valid: { slipNumber: 'S-1', reason: 'Correct the number.', expectedVersion: 1 },
    textKey: 'slipNumber',
  },
  {
    method: 'post',
    path: `/api/finance/slips/${OK_UUID}/void`,
    role: 'finance',
    valid: { reason: 'This slip was entered twice.', expectedVersion: 1 },
    textKey: 'reason',
  },
  { method: 'post', path: '/api/slips', role: 'driver' },
  { method: 'get', path: '/api/slips/mine', role: 'driver' },
  { method: 'get', path: `/api/slips/${OK_UUID}/photo-url`, role: 'driver' },
  { method: 'get', path: `/api/slips/${OK_UUID}`, role: 'driver' },
];

function withField(
  valid: Record<string, unknown> | undefined,
  key: string,
  value: unknown,
): unknown {
  return { ...(valid ?? {}), [key]: value };
}

/**
 * WHY: each row is one bad input the handler must refuse. A 200 here would mean the field
 * was stored or ignored. Building the rows from the route list keeps a new endpoint from
 * shipping without these cases.
 */
function casesFor(target: Target): Case[] {
  const base = { method: target.method, path: target.path, role: target.role };
  const cases: Case[] = [];
  if (target.method === 'get') {
    cases.push(
      { ...base, name: 'extra field', query: { unexpected: '1' } },
      { ...base, name: 'wrong type', query: { limit: ['1', '2'] } },
      { ...base, name: 'empty string', path: `${target.path}?cursor=` },
      { ...base, name: 'long string', query: { q: LONG } },
      { ...base, name: 'null byte', query: { name: NUL } },
      { ...base, name: 'right to left mark', query: { name: RTL } },
      { ...base, name: 'emoji', query: { note: EMOJI } },
      { ...base, name: 'combining character', query: { slipNumber: COMBINING } },
      { ...base, name: 'number as string', query: { limit: 'nope' } },
      { ...base, name: 'negative page size', query: { limit: '-1' } },
      { ...base, name: 'tampered cursor', query: { cursor: 'tampered' } },
      { ...base, name: 'invalid uuid', query: { driverId: BAD_UUID } },
    );
    return cases;
  }
  const valid = target.valid ?? {};
  const textKey = target.textKey ?? 'name';
  // WHY: an empty object is the success body for logout and authenticator setup. A query
  // string on a write is ignored, so those rows also carry an unknown field. Otherwise a
  // valid body would be stored and the case would not be negative.
  const refused = { ...valid, unexpected: true };
  const missing = Object.keys(valid).length === 0 ? { missing: true } : {};
  cases.push(
    { ...base, name: 'missing fields', body: missing },
    { ...base, name: 'extra field', body: refused },
    { ...base, name: 'wrong type', body: withField(valid, textKey, 1) },
    { ...base, name: 'empty string', body: withField(valid, textKey, '') },
    { ...base, name: 'long string', body: withField(valid, textKey, LONG) },
    { ...base, name: 'null byte', body: withField(valid, textKey, NUL) },
    { ...base, name: 'right to left mark', body: withField(valid, 'name', RTL) },
    { ...base, name: 'emoji', body: withField(valid, 'note', EMOJI) },
    { ...base, name: 'combining character', body: withField(valid, 'slipNumber', COMBINING) },
    { ...base, name: 'number as string', body: { ...valid, expectedVersion: '1' } },
    { ...base, name: 'string as array', body: withField(valid, textKey, ['text']) },
    { ...base, name: 'negative page size', query: { limit: '-1' }, body: refused },
    { ...base, name: 'tampered cursor', query: { cursor: 'tampered' }, body: refused },
  );
  if (target.path.includes(OK_UUID)) {
    cases.push({
      ...base,
      name: 'invalid uuid',
      path: target.path.replace(OK_UUID, BAD_UUID),
      body: valid,
    });
  } else {
    cases.push({ ...base, name: 'invalid uuid', body: { ...valid, userId: BAD_UUID } });
  }
  return cases;
}

const cases = targets.flatMap(casesFor);

cases.push({
  name: 'slip number tricks',
  method: 'post',
  path: '/api/slips',
  role: 'driver',
  fields: {
    amount: '10.00',
    fuelType: 'diesel',
    slipNumber: `${RTL}${EMOJI}${COMBINING}`,
    idempotencyKey: OK_UUID,
  },
});

cases.push(
  {
    name: 'login body with role',
    method: 'post',
    path: '/api/auth/login',
    role: 'public',
    body: { email: 'nobody@dev.example', password: PASSWORD, role: 'admin' },
  },
  {
    name: 'login body with driver id',
    method: 'post',
    path: '/api/auth/login',
    role: 'public',
    body: {
      email: 'nobody@dev.example',
      password: PASSWORD,
      driverId: OK_UUID,
    },
  },
);

function isCleanClientError(response: { status: number; body: unknown; text: string }): boolean {
  if (response.status < 400 || response.status >= 500) {
    return false;
  }
  const body = response.body as {
    error?: { code?: unknown; message?: unknown; requestId?: unknown };
  };
  const error = body.error;
  if (!error || typeof error.code !== 'string' || typeof error.message !== 'string') {
    return false;
  }
  if (typeof error.requestId !== 'string') {
    return false;
  }
  return !response.text.includes('"stack"') && !response.text.includes('node:internal');
}

describe('negative input', () => {
  let container: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSession: (() => void) | undefined;
  const agents: Partial<Record<Role, ReturnType<typeof request.agent>>> = {};

  beforeAll(async () => {
    const passwordHash = await hashPassword(PASSWORD);
    container = await startPostgres();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    const sessions = createSession(pool, settings);
    closeSession = () => {
      sessions.close();
    };
    app = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      rateLimits: { apiPerMinute: 100_000, authPerMinute: 100_000 },
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey: TOTP_KEY, storage: unusedPhotoStorage });
      },
    });
    for (const user of [
      { name: 'Neg Driver', email: 'neg.driver@example.com', role: 'driver' },
      { name: 'Neg Finance', email: 'neg.finance@example.com', role: 'finance' },
      { name: 'Neg Admin', email: 'neg.admin@example.com', role: 'admin' },
    ] as const) {
      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
         VALUES ($1, $2, $3, $4, true, false)
         RETURNING id`,
        [user.name, user.email, user.role, passwordHash],
      );
      const id = inserted.rows[0]?.id;
      if (!id) {
        throw new Error('user insert returned no id');
      }
      const agent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
      const loggedIn = await agent
        .post('/api/auth/login')
        .set('Origin', TEST_APP_ORIGIN)
        .send({ email: user.email, password: PASSWORD });
      expect(loggedIn.status).toBe(200);
      if (user.role !== 'driver') {
        const updated = await pool.query(
          `UPDATE "session"
           SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
           WHERE sess->'user'->>'id' = $1`,
          [id],
        );
        expect(updated.rowCount).toBeGreaterThan(0);
      }
      agents[user.role] = agent;
    }
    agents.public = request.agent(app).set('Origin', TEST_APP_ORIGIN);
  }, 180_000);

  afterAll(async () => {
    closeSession?.();
    await pool.end();
    await container.stop();
  });

  it('returns a clean 4xx for every bad input', async () => {
    const failures: string[] = [];
    for (const entry of cases) {
      const agent = agents[entry.role];
      if (!agent) {
        throw new Error(`missing agent ${entry.role}`);
      }
      let call =
        entry.method === 'get'
          ? agent.get(entry.path)
          : entry.method === 'patch'
            ? agent.patch(entry.path)
            : agent.post(entry.path);
      call = call.set('Origin', TEST_APP_ORIGIN);
      if (entry.query) {
        call = call.query(entry.query);
      }
      if (entry.fields) {
        for (const [key, value] of Object.entries(entry.fields)) {
          call = call.field(key, value);
        }
        call = call.attach('photo', Buffer.from('not-an-image'), 'slip.jpg');
      } else if (entry.method !== 'get') {
        call = call.send(entry.body ?? {});
      }
      const response = await call;
      if (!isCleanClientError(response)) {
        failures.push(
          `${entry.method.toUpperCase()} ${entry.path} ${entry.name} -> ${response.status} ${response.text.slice(0, 180)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  }, 180_000);
});
