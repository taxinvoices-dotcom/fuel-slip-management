import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { verifyPassword } from '../src/modules/auth/password.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import {
  clearSessionReadCache,
  createSession,
  type SessionSettings,
} from '../src/modules/auth/session.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
const HOUR = 60 * 60 * 1000;
const PLANTED_SECRET = 'super-secret-totp-value';

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * HOUR,
};

type Agent = ReturnType<typeof request.agent>;

describe('admin users and vehicles', () => {
  let container: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSession: (() => void) | undefined;
  let passwordHash = '';
  let adminA = '';
  let adminB = '';
  let driverId = '';
  let adminAgent: Agent;

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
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
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey: TOTP_KEY, storage: unusedPhotoStorage });
      },
    });
    adminA = await insertUser('Admin One', 'admin.one@example.com', 'admin');
    adminB = await insertUser('Admin Two', 'admin.two@example.com', 'admin');
    driverId = await insertUser('Driver One', 'driver.one@example.com', 'driver');
    adminAgent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const loggedIn = await login(adminAgent, 'admin.one@example.com', '203.0.113.50');
    expect(loggedIn.status).toBe(200);
    await markMfaVerified(adminA);
  }, 180_000);

  afterAll(async () => {
    closeSession?.();
    await pool.end();
    await container.stop();
  });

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
    if (!id) {
      throw new Error('user insert returned no id');
    }
    return id;
  }

  function login(agent: Agent, email: string, ip: string) {
    return agent
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', ip)
      .set('User-Agent', 'FuelSlipTest/1')
      .send({ email, password: PASSWORD });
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

  async function sessionCount(userId: string): Promise<number> {
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "session" WHERE sess->'user'->>'id' = $1`,
      [userId],
    );
    return result.rows[0]?.count ?? 0;
  }

  it('searches users by name and pages with a cursor', async () => {
    const byName = await adminAgent.get('/api/admin/users').query({ q: 'Admin One' });
    expect(byName.status).toBe(200);
    expect(byName.body.users).toEqual([
      expect.objectContaining({ email: 'admin.one@example.com', role: 'admin' }),
    ]);
    expect(JSON.stringify(byName.body)).not.toContain('password_hash');

    const page = await adminAgent.get('/api/admin/users').query({ limit: 1 });
    expect(page.body.users).toHaveLength(1);
    expect(typeof page.body.nextCursor).toBe('string');
    const next = await adminAgent
      .get('/api/admin/users')
      .query({ limit: 1, cursor: page.body.nextCursor });
    expect(next.status).toBe(200);
    expect(next.body.users).toHaveLength(1);
    expect(next.body.users[0].id).not.toBe(page.body.users[0].id);
  });

  it('refuses an admin who tries to disable their own account', async () => {
    const response = await adminAgent.post(`/api/admin/users/${adminA}/disable`).send({});
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SELF_ACTION');
    const row = await pool.query<{ is_active: boolean }>(
      `SELECT is_active FROM users WHERE id = $1`,
      [adminA],
    );
    expect(row.rows[0]?.is_active).toBe(true);
  });

  it('refuses to disable the last active admin', async () => {
    await pool.query(`UPDATE users SET is_active = false, deactivated_at = now() WHERE id = $1`, [
      adminB,
    ]);
    try {
      const response = await adminAgent.post(`/api/admin/users/${adminA}/disable`).send({});
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('LAST_ADMIN');
      const row = await pool.query<{ is_active: boolean }>(
        `SELECT is_active FROM users WHERE id = $1`,
        [adminA],
      );
      expect(row.rows[0]?.is_active).toBe(true);
    } finally {
      await pool.query(`UPDATE users SET is_active = true, deactivated_at = NULL WHERE id = $1`, [
        adminB,
      ]);
    }
  });

  it('ends the driver session when an admin disables that driver', async () => {
    const driver = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    expect((await login(driver, 'driver.one@example.com', '203.0.113.51')).status).toBe(200);
    expect(await sessionCount(driverId)).toBe(1);

    const disabled = await adminAgent.post(`/api/admin/users/${driverId}/disable`).send({});
    expect(disabled.status).toBe(204);
    expect(await sessionCount(driverId)).toBe(0);

    const next = await driver.get('/api/auth/me');
    expect(next.status).toBe(401);
    expect(next.body.error.code).toBe('UNAUTHENTICATED');

    const disabledAudit = await pool.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'user_disabled'`,
      [driverId],
    );
    expect(disabledAudit.rowCount).toBe(1);
    const enabled = await adminAgent.post(`/api/admin/users/${driverId}/enable`).send({});
    expect(enabled.status).toBe(204);
    const enabledAudit = await pool.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'user_enabled'`,
      [driverId],
    );
    expect(enabledAudit.rowCount).toBe(1);
    const renamed = await adminAgent
      .patch(`/api/admin/users/${driverId}`)
      .send({ name: 'Driver Renamed' });
    expect(renamed.status).toBe(200);
    const updatedAudit = await pool.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'user_updated'`,
      [driverId],
    );
    expect(updatedAudit.rowCount).toBe(1);
  });

  it('rejects a second plate that differs only by case and spaces', async () => {
    const created = await adminAgent
      .post('/api/admin/vehicles')
      .send({ registration: 'CA 123 GP', description: 'Bakkie' });
    expect(created.status).toBe(201);
    expect(created.body.vehicle.registration).toBe('CA123GP');
    const edited = await adminAgent
      .patch(`/api/admin/vehicles/${created.body.vehicle.id}`)
      .send({ description: 'Workshop bakkie' });
    expect(edited.status).toBe(200);

    const duplicate = await adminAgent
      .post('/api/admin/vehicles')
      .send({ registration: 'ca123gp' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('REGISTRATION_TAKEN');
    expect(duplicate.body.error.message).toBe('A vehicle with that registration already exists.');

    const active = await request(app).get('/api/vehicles/active').set('Cookie', '');
    expect(active.status).toBe(401);

    const driver = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const replacement = await insertUser('Driver Two', 'driver.two@example.com', 'driver');
    expect((await login(driver, 'driver.two@example.com', '203.0.113.52')).status).toBe(200);
    const plates = await driver.get('/api/vehicles/active');
    expect(plates.status).toBe(200);
    // WHY: shuffle can create other vehicles in this file first. The list must include
    // this plate, and it must not have to be the only row.
    expect(plates.body.vehicles).toEqual(
      expect.arrayContaining([{ id: created.body.vehicle.id, registration: 'CA123GP' }]),
    );

    const hidden = await adminAgent
      .post(`/api/admin/vehicles/${created.body.vehicle.id}/deactivate`)
      .send({});
    expect(hidden.status).toBe(204);
    const after = await driver.get('/api/vehicles/active');
    expect(after.body.vehicles).not.toEqual(
      expect.arrayContaining([{ id: created.body.vehicle.id, registration: 'CA123GP' }]),
    );
    expect(replacement).toBeTruthy();
    const vehicleAudit = await pool.query<{ action: string }>(
      `SELECT action FROM audit_log
       WHERE entity_id = $1 AND action IN ('vehicle_created', 'vehicle_updated', 'vehicle_deactivated')
       ORDER BY id`,
      [created.body.vehicle.id],
    );
    expect(vehicleAudit.rows.map((row) => row.action)).toEqual([
      'vehicle_created',
      'vehicle_updated',
      'vehicle_deactivated',
    ]);
  });

  it('writes audit rows that do not contain the password or the authenticator secret', async () => {
    const created = await adminAgent.post('/api/admin/users').send({
      name: 'New Driver',
      email: 'new.driver@example.com',
      role: 'driver',
    });
    expect(created.status).toBe(201);
    expect(created.body.user.mustChangePassword).toBe(true);
    expect(created.body.password).toEqual(expect.any(String));
    const createdId = created.body.user.id as string;
    const oneTime = created.body.password as string;
    const stored = await pool.query<{ password_hash: string; must_change_password: boolean }>(
      `SELECT password_hash, must_change_password FROM users WHERE id = $1`,
      [createdId],
    );
    expect(stored.rows[0]?.must_change_password).toBe(true);
    expect(await verifyPassword(stored.rows[0]?.password_hash, oneTime)).toBe(true);

    const signedIn = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const loggedIn = await signedIn
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.53')
      .send({ email: 'new.driver@example.com', password: oneTime });
    expect(loggedIn.status).toBe(200);
    expect(await sessionCount(createdId)).toBe(1);

    const reset = await adminAgent.post(`/api/admin/users/${createdId}/reset-password`).send({});
    expect(reset.status).toBe(200);
    expect(reset.body.password).not.toBe(oneTime);
    expect(await sessionCount(createdId)).toBe(0);
    expect(await verifyPassword(stored.rows[0]?.password_hash, reset.body.password)).toBe(false);

    await pool.query(`UPDATE users SET totp_secret_enc = $2, totp_enabled = true WHERE id = $1`, [
      createdId,
      PLANTED_SECRET,
    ]);
    const cleared = await adminAgent.post(`/api/admin/users/${createdId}/reset-mfa`).send({});
    expect(cleared.status).toBe(204);
    const secret = await pool.query<{ totp_secret_enc: string | null; totp_enabled: boolean }>(
      `SELECT totp_secret_enc, totp_enabled FROM users WHERE id = $1`,
      [createdId],
    );
    expect(secret.rows[0]?.totp_secret_enc).toBeNull();
    expect(secret.rows[0]?.totp_enabled).toBe(false);

    const audit = await pool.query<{ action: string; before: string; after: string }>(
      `SELECT action, coalesce(before::text, '') AS before, coalesce(after::text, '') AS after
       FROM audit_log WHERE entity_id = $1 ORDER BY id`,
      [createdId],
    );
    const actions = audit.rows.map((row) => row.action);
    expect(actions).toEqual(['user_created', 'login_success', 'password_reset', 'mfa_reset']);
    const dumped = audit.rows.map((row) => `${row.before}\n${row.after}`).join('\n');
    expect(dumped).not.toContain(oneTime);
    expect(dumped).not.toContain(reset.body.password);
    expect(dumped).not.toContain('password_hash');
    expect(dumped).not.toContain('argon2');
    expect(dumped).not.toContain(PLANTED_SECRET);
  });

  it('rejects a bad admin body, a bad id, and a missing row', async () => {
    const badUser = await adminAgent.post('/api/admin/users').send({ name: '' });
    expect(badUser.status).toBe(400);
    const badList = await adminAgent.get('/api/admin/users').query({ limit: 0 });
    expect(badList.status).toBe(400);
    const badId = await adminAgent.patch('/api/admin/users/not-a-uuid').send({ name: 'Pat' });
    expect(badId.status).toBe(400);
    const missing = await adminAgent
      .patch('/api/admin/users/11111111-1111-4111-8111-111111111111')
      .send({ name: 'Pat' });
    expect(missing.status).toBe(404);
    const emptyPatch = await adminAgent.patch(`/api/admin/users/${driverId}`).send({});
    expect(emptyPatch.status).toBe(400);
    const enabled = await adminAgent.post(`/api/admin/users/${driverId}/enable`).send({});
    expect(enabled.status).toBe(204);
    const missingReset = await adminAgent
      .post('/api/admin/users/11111111-1111-4111-8111-111111111111/reset-password')
      .send({});
    expect(missingReset.status).toBe(404);
    const missingMfa = await adminAgent
      .post('/api/admin/users/11111111-1111-4111-8111-111111111111/reset-mfa')
      .send({});
    expect(missingMfa.status).toBe(404);
    const badVehicle = await adminAgent.post('/api/admin/vehicles').send({ registration: '' });
    expect(badVehicle.status).toBe(400);
    const badVehicleId = await adminAgent
      .patch('/api/admin/vehicles/not-a-uuid')
      .send({ description: 'Yard' });
    expect(badVehicleId.status).toBe(400);
    const missingVehicle = await adminAgent
      .post('/api/admin/vehicles/11111111-1111-4111-8111-111111111111/deactivate')
      .send({});
    expect(missingVehicle.status).toBe(404);
    const badCursor = await adminAgent.get('/api/vehicles/active').query({ cursor: '!!!' });
    expect(badCursor.status).toBe(400);

    const first = await adminAgent.post('/api/admin/vehicles').send({ registration: 'CA90001' });
    const second = await adminAgent.post('/api/admin/vehicles').send({ registration: 'CA90002' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const clash = await adminAgent
      .patch(`/api/admin/vehicles/${second.body.vehicle.id}`)
      .send({ registration: 'CA90001' });
    expect(clash.status).toBe(409);
    const invalidPlate = await adminAgent
      .patch(`/api/admin/vehicles/${second.body.vehicle.id}`)
      .send({ registration: 'A'.repeat(33) });
    expect(invalidPlate.status).toBe(400);
    expect(invalidPlate.body.error.code).toBe('REGISTRATION_INVALID');
    const missingPatch = await adminAgent
      .patch('/api/admin/vehicles/11111111-1111-4111-8111-111111111111')
      .send({ description: 'Gone' });
    expect(missingPatch.status).toBe(404);
    const stopped = await adminAgent
      .post(`/api/admin/vehicles/${first.body.vehicle.id}/deactivate`)
      .send({});
    expect(stopped.status).toBe(204);
    const stoppedAgain = await adminAgent
      .post(`/api/admin/vehicles/${first.body.vehicle.id}/deactivate`)
      .send({});
    expect(stoppedAgain.status).toBe(204);
    const badVehicleList = await adminAgent.get('/api/admin/vehicles').query({ limit: 0 });
    expect(badVehicleList.status).toBe(400);
    const missingDisable = await adminAgent
      .post('/api/admin/users/11111111-1111-4111-8111-111111111111/disable')
      .send({});
    expect(missingDisable.status).toBe(404);
    const badDisable = await adminAgent.post('/api/admin/users/not-a-uuid/disable').send({});
    expect(badDisable.status).toBe(400);
  });

  it('refuses the next driver request after disable when session reads are cached', async () => {
    const sessions = createSession(pool, settings, { cacheReads: true });
    const cachedApp = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey: TOTP_KEY, storage: unusedPhotoStorage });
      },
    });
    const admin = request.agent(cachedApp).set('Origin', TEST_APP_ORIGIN);
    const driver = request.agent(cachedApp).set('Origin', TEST_APP_ORIGIN);
    try {
      expect((await login(admin, 'admin.one@example.com', '203.0.113.52')).status).toBe(200);
      await markMfaVerified(adminA);
      // WHY: the SQL flag write is hidden while the unverified session is still cached.
      clearSessionReadCache();
      expect((await login(driver, 'driver.one@example.com', '203.0.113.53')).status).toBe(200);
      expect((await driver.get('/api/auth/me')).status).toBe(200);
      const disabled = await admin.post(`/api/admin/users/${driverId}/disable`).send({});
      expect(disabled.status).toBe(204);
      const next = await driver.get('/api/auth/me');
      expect(next.status).toBe(401);
      expect(next.body.error.code).toBe('UNAUTHENTICATED');
    } finally {
      sessions.close();
      clearSessionReadCache();
      await adminAgent.post(`/api/admin/users/${driverId}/enable`).send({});
    }
  });
});
