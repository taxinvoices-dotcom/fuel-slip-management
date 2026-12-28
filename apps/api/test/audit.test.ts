import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { withTransaction } from '../src/db/tx.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { AUDIT_ACTIONS } from '../src/modules/audit/actions.ts';
import { record } from '../src/modules/audit/record.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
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

function keysOf(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      keysOf(item, found);
    }
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      found.push(key);
      keysOf(nested, found);
    }
  }
  return found;
}

describe('audit action coverage', () => {
  it('fails when an action in the union is never emitted by another test', async () => {
    const folder = dirname(fileURLToPath(import.meta.url));
    const names = (await readdir(folder)).filter(
      (name) => name.endsWith('.ts') && name !== 'audit.test.ts',
    );
    const source = (
      await Promise.all(names.map((name) => readFile(join(folder, name), 'utf8')))
    ).join('\n');
    const missing = AUDIT_ACTIONS.filter((action) => !source.includes(`'${action}'`));
    expect(missing).toEqual([]);
  });
});

describe('audit log', () => {
  let postgres: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSessions: (() => void) | undefined;
  let passwordHash = '';
  let adminId = '';
  let adminCookie = '';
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
    adminId = await insertUser('Admin Audit', 'admin.audit@example.com', 'admin');
    await insertUser('Finance Audit', 'finance.audit@example.com', 'finance');
    await insertUser('Driver Audit', 'driver.audit@example.com', 'driver');
    adminCookie = await login('admin.audit@example.com', '203.0.113.60');
    financeCookie = await login('finance.audit@example.com', '203.0.113.61');
    driverCookie = await login('driver.audit@example.com', '203.0.113.62');
    await markMfaVerified(adminId);
  }, 180_000);

  afterAll(async () => {
    closeSessions?.();
    await pool?.end();
    await postgres?.stop();
  });

  it('strips password, hash, token, and secret keys from the stored row', async () => {
    const requestId = `strip-${randomUUID()}`;
    await record(pool, {
      actor: { id: adminId, role: 'admin' },
      action: 'user_updated',
      entityType: 'user',
      entityId: adminId,
      before: {
        name: 'Ada',
        password: 'plain-password',
        password_hash: 'stored-hash',
        profile: {
          totp_secret_enc: 'encrypted-secret',
          token: 'session-token',
          secret: 'nested-secret',
          city: 'Durban',
        },
        codes: [
          { secret: 'backup-one', label: 'home' },
          { token: 'backup-two', keep: true },
        ],
      },
      after: { name: 'Bea', password: 'next-password' },
      reason: 'Rename',
      req: {
        ip: '203.0.113.10',
        id: requestId,
        get(name: string) {
          return name.toLowerCase() === 'user-agent' ? 'FuelSlipTest/1' : undefined;
        },
      },
    });
    const stored = await pool.query<{
      before: unknown;
      after: unknown;
      ip: string;
      user_agent: string;
      request_id: string;
    }>(
      `SELECT before, after, host(ip) AS ip, user_agent, request_id
       FROM audit_log WHERE request_id = $1`,
      [requestId],
    );
    const row = stored.rows[0];
    expect(row).toBeDefined();
    const text = JSON.stringify({ before: row?.before, after: row?.after });
    expect(keysOf(row?.before).sort()).toEqual([
      'city',
      'codes',
      'keep',
      'label',
      'name',
      'profile',
    ]);
    expect(keysOf(row?.after)).toEqual(['name']);
    expect(text).not.toContain('plain-password');
    expect(text).not.toContain('stored-hash');
    expect(text).not.toContain('encrypted-secret');
    expect(text).not.toContain('session-token');
    expect(text).not.toContain('nested-secret');
    expect(text).not.toContain('backup-one');
    expect(text).not.toContain('backup-two');
    expect(text).not.toContain('next-password');
    expect(text).toContain('Durban');
    expect(row?.ip).toBe('203.0.113.10');
    expect(row?.user_agent).toBe('FuelSlipTest/1');
    expect(row?.request_id).toBe(requestId);
  });

  it('rolls the audit row back when the transaction fails', async () => {
    const requestId = `rollback-${randomUUID()}`;
    await expect(
      withTransaction(pool, async (client) => {
        await record(client, {
          actor: { id: adminId, role: 'admin' },
          action: 'user_updated',
          entityType: 'user',
          entityId: adminId,
          before: { name: 'Ada' },
          after: { name: 'Bea' },
          req: { ip: '203.0.113.11', id: requestId, get: () => 'FuelSlipTest/1' },
        });
        throw new Error('save failed');
      }),
    ).rejects.toThrow('save failed');
    const left = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE request_id = $1`,
      [requestId],
    );
    expect(left.rows[0]?.n).toBe(0);
  });

  it('refuses the list to anyone who is not an admin', async () => {
    const finance = await request(app)
      .get('/api/admin/audit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(finance.status).toBe(403);
    const driver = await request(app)
      .get('/api/admin/audit')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(driver.status).toBe(403);
    const anonymous = await request(app).get('/api/admin/audit').set('Origin', TEST_APP_ORIGIN);
    expect(anonymous.status).toBe(401);
  });

  it('pages fifty events at a time and filters by actor, action, entity, and time', async () => {
    const marker = `page-${randomUUID()}`;
    const ids: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const requestId = `${marker}-${index}`;
      ids.push(requestId);
      await record(pool, {
        actor: { id: adminId, role: 'admin' },
        action: 'vehicle_updated',
        entityType: 'vehicle',
        entityId: adminId,
        reason: marker,
        req: { ip: '203.0.113.12', id: requestId, get: () => 'FuelSlipTest/1' },
      });
    }
    const first = await request(app)
      .get('/api/admin/audit')
      .query({ action: 'vehicle_updated', entity: 'vehicle', actor: adminId })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(first.status).toBe(200);
    expect(first.body.events).toHaveLength(50);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(first.body.events[0].requestId).toBe(ids[50]);
    expect(first.body.events[0].actorName).toBe('Admin Audit');
    expect(first.body.events[0].before).toBeUndefined();
    expect(first.body.events[0].ip).toBeUndefined();
    const second = await request(app)
      .get('/api/admin/audit')
      .query({ action: 'vehicle_updated', cursor: first.body.nextCursor })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(second.status).toBe(200);
    const pageIds = [...first.body.events, ...second.body.events].map(
      (event) => event.requestId as string,
    );
    const ours = pageIds.filter((id) => id.startsWith(marker));
    expect(new Set(ours).size).toBe(51);
    expect(ours).toContain(ids[0]);
    // WHY: the page boundary sits inside one millisecond. A cursor built from a JavaScript
    // date drops those microseconds, and the next page then misses the older row.
    const microMarker = `micro-${randomUUID()}`;
    await pool.query(
      `INSERT INTO audit_log (at, actor_id, actor_role, action, entity_type, entity_id, request_id)
       SELECT CASE
                WHEN series < 49 THEN timestamptz '2098-06-01 12:00:01+00'
                WHEN series = 49 THEN timestamptz '2098-06-01 12:00:00.000200+00'
                ELSE timestamptz '2098-06-01 12:00:00.000100+00'
              END,
              $1::uuid, 'admin', 'vehicle_updated', 'vehicle', $1::text, $2 || '-' || series::text
       FROM generate_series(0, 50) AS series`,
      [adminId, microMarker],
    );
    const microFirst = await request(app)
      .get('/api/admin/audit')
      .query({ action: 'vehicle_updated', entity: 'vehicle', actor: adminId })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(microFirst.status).toBe(200);
    const microSecond = await request(app)
      .get('/api/admin/audit')
      .query({
        action: 'vehicle_updated',
        entity: 'vehicle',
        actor: adminId,
        cursor: microFirst.body.nextCursor,
      })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(microSecond.status).toBe(200);
    const microIds = [...microFirst.body.events, ...microSecond.body.events]
      .map((event) => event.requestId as string)
      .filter((id) => id.startsWith(microMarker));
    expect(new Set(microIds).size).toBe(51);
    const byEntity = await request(app)
      .get('/api/admin/audit')
      .query({ entity: adminId, action: 'vehicle_updated' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(byEntity.status).toBe(200);
    expect(byEntity.body.events.length).toBeGreaterThan(0);
    const bounded = await request(app)
      .get('/api/admin/audit')
      .query({ from: '2099-01-01T00:00:00.000Z', to: '2099-01-02T00:00:00.000Z' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(bounded.status).toBe(200);
    expect(bounded.body.events).toEqual([]);
    const unknown = await request(app)
      .get('/api/admin/audit')
      .query({ total: '1' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(unknown.status).toBe(400);
    const badAction = await request(app)
      .get('/api/admin/audit')
      .query({ action: 'not_an_action' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(badAction.status).toBe(400);
    const badCursor = await request(app)
      .get('/api/admin/audit')
      .query({ cursor: 'not-a-cursor' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(badCursor.status).toBe(400);
    const badEvent = await request(app)
      .get('/api/admin/audit/abc')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(badEvent.status).toBe(400);
    const missingEvent = await request(app)
      .get('/api/admin/audit/999999999')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(missingEvent.status).toBe(404);
    const badActor = await request(app)
      .get('/api/admin/audit')
      .query({ actor: 'nope' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(badActor.status).toBe(400);
    const badFrom = await request(app)
      .get('/api/admin/audit')
      .query({ from: 'yesterday' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(badFrom.status).toBe(400);
    const backwards = await request(app)
      .get('/api/admin/audit')
      .query({ from: '2026-12-07T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(backwards.status).toBe(400);
  });

  it('returns before and after for one event and keeps them off the list', async () => {
    const requestId = `detail-${randomUUID()}`;
    await record(pool, {
      actor: { id: adminId, role: 'admin' },
      action: 'user_updated',
      entityType: 'user',
      entityId: adminId,
      before: { name: 'Admin Audit', role: 'admin', password: 'must-not-leak' },
      after: { name: 'Admin Renamed', role: 'admin' },
      req: { ip: '203.0.113.12', id: requestId, get: () => 'FuelSlipTest/1' },
    });
    const listed = await request(app)
      .get('/api/admin/audit')
      .query({ action: 'user_updated', actor: adminId })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(listed.status).toBe(200);
    const row = (listed.body.events as { id: string; requestId: string; before?: unknown }[]).find(
      (event) => event.requestId === requestId,
    );
    expect(row?.before).toBeUndefined();
    expect(row?.id).toEqual(expect.any(String));
    const detail = await request(app)
      .get(`/api/admin/audit/${row?.id}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(detail.status).toBe(200);
    expect(detail.body.event.before).toEqual({ name: 'Admin Audit', role: 'admin' });
    expect(detail.body.event.after).toEqual({ name: 'Admin Renamed', role: 'admin' });
    expect(detail.body.event.ip).toBeUndefined();
    const missing = await request(app)
      .get('/api/admin/audit/999999999')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(missing.status).toBe(404);
  });

  async function insertUser(
    name: string,
    email: string,
    role: 'admin' | 'finance' | 'driver',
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
});
