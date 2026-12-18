import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { withTransaction } from '../src/db/tx.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import type { AuditTrail } from '../src/modules/auth/account.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { backoffMinutes } from '../src/modules/mail/backoff.ts';
import {
  countAwaitingReview,
  lockPending,
  processOutboxOnce,
} from '../src/modules/mail/deliver.ts';
import type { EmailProvider, OutboundEmail } from '../src/modules/mail/provider.ts';
import { insertSlipBundle } from '../src/modules/slips/queries.ts';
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

const trail: AuditTrail = { ip: '203.0.113.20', userAgent: 'vitest', requestId: 'worker-test' };

describe('notification worker', () => {
  let postgres: StartedPostgreSqlContainer;
  let pool: Pool;
  let app: Express;
  let closeSession: (() => void) | undefined;
  let passwordHash = '';
  let driverId = '';
  let vehicleId = '';
  let financeCookie = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    postgres = await new PostgreSqlContainer('postgres:16').start();
    await runMigrations(postgres.getConnectionUri(), 'up');
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    const sessions = createSession(pool, settings);
    closeSession = () => {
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
    driverId = await insertUser('Dev Driver', 'driver.mail@example.com', 'driver', true, true);
    vehicleId = await insertVehicle('CA20001');
    const financeId = await insertUser(
      'Finance In',
      'finance.in@example.com',
      'finance',
      true,
      true,
    );
    await insertUser('Finance Off', 'finance.off@example.com', 'finance', true, false);
    await insertUser('Finance Stopped', 'finance.stopped@example.com', 'finance', false, true);
    await insertUser('Admin In', 'admin.mail@example.com', 'admin', true, true);
    financeCookie = await login('finance.in@example.com');
    await markMfaVerified(financeId);
  }, 180_000);

  afterAll(async () => {
    closeSession?.();
    await pool?.end();
    await postgres?.stop();
  });

  it('creates one outbox row and sends it once to opted-in finance users', async () => {
    const slip = await insertSlip('42.50');
    const slipId = slip.id;
    const pending = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM notification_outbox WHERE payload->>'slipId' = $1`,
      [slipId],
    );
    expect(pending.rows[0]?.count).toBe(1);

    const sent: OutboundEmail[] = [];
    const claimed = await processOutboxOnce(pool, {
      appOrigin: TEST_APP_ORIGIN,
      provider: capture(sent),
    });
    expect(claimed).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe('finance.in@example.com');
    expect(sent[0]?.subject).toBe('New fuel slip: R42.50 diesel by Dev Driver');
    const text = sent[0]?.text ?? '';
    expect(text).toContain(`${TEST_APP_ORIGIN}/finance/slips/${slipId}`);
    expect(text).toContain('SAST');
    expect(text.includes(slip.photoKey)).toBe(false);
    expect(/photo|X-Amz|\.jpg/i.test(text)).toBe(false);

    const row = await pool.query<{ status: string }>(
      `SELECT status FROM notification_outbox WHERE payload->>'slipId' = $1`,
      [slipId],
    );
    expect(row.rows[0]?.status).toBe('sent');

    await pool.query(`UPDATE users SET notify_on_upload = false WHERE role = 'finance'`);
    const quiet = await insertSlip('1.00');
    const quietSent: OutboundEmail[] = [];
    await processOutboxOnce(pool, { appOrigin: TEST_APP_ORIGIN, provider: capture(quietSent) });
    expect(quietSent).toHaveLength(0);
    const quietRow = await pool.query<{ status: string }>(
      `SELECT status FROM notification_outbox WHERE payload->>'slipId' = $1`,
      [quiet.id],
    );
    expect(quietRow.rows[0]?.status).toBe('sent');
    await pool.query(
      `UPDATE users SET notify_on_upload = true WHERE email = 'finance.in@example.com'`,
    );
  });

  it('retries with growing delays and fails after 6 attempts', async () => {
    const slip = await insertSlip('7.00');
    const slipId = slip.id;
    const captured: string[] = [];
    const provider: EmailProvider = {
      async send() {
        throw new Error('mailbox down for finance.in@example.com');
      },
    };
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await processOutboxOnce(pool, {
        appOrigin: TEST_APP_ORIGIN,
        provider,
        captureException: (error) => {
          captured.push(error instanceof Error ? error.message : 'unknown');
        },
      });
      const row = await pool.query<{
        status: string;
        attempts: number;
        last_error: string;
        wait_seconds: number;
      }>(
        `SELECT status, attempts, last_error,
                EXTRACT(EPOCH FROM (next_attempt_at - now()))::int AS wait_seconds
         FROM notification_outbox
         WHERE payload->>'slipId' = $1`,
        [slipId],
      );
      const current = row.rows[0];
      expect(current?.attempts).toBe(attempt);
      expect(current?.last_error).toBe('mailbox down for [email]');
      if (attempt < 6) {
        expect(current?.status).toBe('pending');
        const seconds = backoffMinutes(attempt) * 60;
        expect(current?.wait_seconds ?? 0).toBeGreaterThan(seconds - 5);
        expect(current?.wait_seconds ?? 0).toBeLessThan(seconds + 5);
        await pool.query(
          `UPDATE notification_outbox SET next_attempt_at = now() WHERE payload->>'slipId' = $1`,
          [slipId],
        );
      } else {
        expect(current?.status).toBe('failed');
      }
    }
    expect(captured).toEqual([expect.stringContaining('failed after 6 attempts')]);
    expect(captured[0]?.includes('@')).toBe(false);
    const saved = await pool.query<{ status: string; photo_key: string }>(
      `SELECT status::text AS status, photo_key FROM fuel_slips WHERE id = $1`,
      [slipId],
    );
    expect(saved.rows[0]).toEqual({ status: 'submitted', photo_key: slip.photoKey });
  });

  it('does not let a second worker send a row the first worker holds', async () => {
    const slipId = (await insertSlip('8.00')).id;
    const holder = await pool.connect();
    const other = await pool.connect();
    try {
      await holder.query('BEGIN');
      const held = await lockPending(holder);
      expect(held.map((row) => slipIdFrom(row.payload))).toContain(slipId);
      await other.query('BEGIN');
      const skipped = await lockPending(other);
      expect(skipped.map((row) => slipIdFrom(row.payload))).not.toContain(slipId);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await holder.query('ROLLBACK').catch(() => undefined);
      other.release();
      holder.release();
    }

    let sends = 0;
    const provider: EmailProvider = {
      async send() {
        sends += 1;
        await new Promise((resolveSleep) => {
          setTimeout(resolveSleep, 200);
        });
      },
    };
    await Promise.all([
      processOutboxOnce(pool, { appOrigin: TEST_APP_ORIGIN, provider }),
      processOutboxOnce(pool, { appOrigin: TEST_APP_ORIGIN, provider }),
    ]);
    expect(sends).toBe(1);
    const row = await pool.query<{ status: string }>(
      `SELECT status FROM notification_outbox WHERE payload->>'slipId' = $1`,
      [slipId],
    );
    expect(row.rows[0]?.status).toBe('sent');
  });

  it('counts slips awaiting review on the partial index and reports the queue', async () => {
    const before = await countAwaitingReview(pool);
    const waiting = (await insertSlip('9.00')).id;
    const voided = (await insertSlip('9.10')).id;
    const queried = (await insertSlip('9.20')).id;
    await pool.query(`UPDATE fuel_slips SET voided_at = now() WHERE id = $1`, [voided]);
    await pool.query(`UPDATE fuel_slips SET status = 'queried' WHERE id = $1`, [queried]);
    await pool.query(
      `UPDATE notification_outbox SET status = 'sent' WHERE payload->>'slipId' = ANY($1::text[])`,
      [[waiting, voided, queried]],
    );
    expect(await countAwaitingReview(pool)).toBe(before + 1);

    const summary = await request(app)
      .get('/api/finance/alerts/summary')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(summary.status).toBe(200);
    expect(summary.body).toEqual({ awaitingReview: before + 1 });

    await pool.query(
      `INSERT INTO notification_outbox (kind, payload, status, created_at, next_attempt_at)
       VALUES ('slip_uploaded', $1::jsonb, 'pending', now() - interval '2 hours', now() + interval '1 day')`,
      [JSON.stringify({ slipId: waiting })],
    );
    const metrics = await request(app)
      .get('/api/finance/alerts/metrics')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(metrics.status).toBe(200);
    expect(metrics.body.pending).toBeGreaterThanOrEqual(1);
    expect(metrics.body.oldestPendingAgeSeconds).toBeGreaterThan(7000);
  });

  async function insertUser(
    name: string,
    email: string,
    role: 'driver' | 'finance' | 'admin',
    active: boolean,
    notify: boolean,
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password, notify_on_upload)
       VALUES ($1, $2, $3, $4, $5, false, $6)
       RETURNING id`,
      [name, email, role, passwordHash, active, notify],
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

  async function login(email: string): Promise<string> {
    const response = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', '203.0.113.21')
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

  async function insertSlip(amount: string): Promise<{ id: string; photoKey: string }> {
    const photoKey = `slips/${randomUUID()}.jpg`;
    const stored = await withTransaction(pool, (client) =>
      insertSlipBundle(client, {
        driverId,
        vehicleId,
        fuelType: 'diesel',
        amount,
        litres: null,
        slipNumber: null,
        at: new Date('2026-12-17T12:47:00.000Z'),
        photoKey,
        checksum: (randomUUID() + randomUUID()).replace(/-/g, ''),
        bytes: 1200,
        idempotencyKey: randomUUID(),
        trail,
      }),
    );
    return { id: stored.id, photoKey };
  }
});

function capture(sent: OutboundEmail[]): EmailProvider {
  return {
    async send(message) {
      sent.push(message);
    },
  };
}

function slipIdFrom(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('slipId' in payload)) {
    return undefined;
  }
  const value = (payload as { slipId?: unknown }).slipId;
  return typeof value === 'string' ? value : undefined;
}
