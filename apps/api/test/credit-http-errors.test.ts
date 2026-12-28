import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { startPostgres, type TestPostgres } from './containers.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';

const flags = vi.hoisted(() => ({ breakMoney: false, failWrites: false }));

vi.mock('@fsms/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fsms/shared')>();
  return {
    ...actual,
    parseMoney: (input: string) => {
      if (flags.breakMoney && input === '12.00') {
        throw new Error('money parser failed');
      }
      return actual.parseMoney(input);
    },
  };
});

vi.mock('../src/db/tx.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/tx.ts')>();
  return {
    ...actual,
    withTransaction: async (...args: Parameters<typeof actual.withTransaction>) => {
      if (flags.failWrites) {
        throw new Error('credit write failed');
      }
      return actual.withTransaction(...args);
    },
  };
});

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

describe('credit route failures', () => {
  let postgres: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSessions: (() => void) | undefined;
  let financeCookie = '';

  beforeAll(async () => {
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
    const passwordHash = await hashPassword(PASSWORD);
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
       VALUES ('Finance Errors', 'finance.errors@example.com', 'finance', $1, true, false)
       RETURNING id`,
      [passwordHash],
    );
    const financeId = inserted.rows[0]?.id;
    if (!financeId) {
      throw new Error('finance insert returned no id');
    }
    const login = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', '203.0.113.70')
      .send({ email: 'finance.errors@example.com', password: PASSWORD });
    expect(login.status).toBe(200);
    const header = login.headers['set-cookie'];
    const line = Array.isArray(header) ? header[0] : header;
    financeCookie = (line ?? '').split(';')[0] ?? '';
    await pool.query(
      `UPDATE "session"
       SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
       WHERE sess->'user'->>'id' = $1`,
      [financeId],
    );
  });

  afterAll(async () => {
    closeSessions?.();
    await pool.end();
    await postgres.stop();
  });

  it('passes a parser failure and a failed write to the error handler', async () => {
    flags.breakMoney = true;
    const parsed = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '12.00', effectiveFrom: '2026-12-01' });
    expect(parsed.status).toBe(500);
    flags.breakMoney = false;
    flags.failWrites = true;

    const written = await request(app)
      .post('/api/finance/credit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ type: 'top_up', amount: '13.00', effectiveFrom: '2026-12-01' });
    expect(written.status).toBe(500);

    const voided = await request(app)
      .post('/api/finance/credit/11111111-1111-4111-8111-111111111111/void')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'The write failed.' });
    expect(voided.status).toBe(500);
  });
});
