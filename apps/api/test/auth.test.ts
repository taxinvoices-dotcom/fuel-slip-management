import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advanceTime, freezeTime, restoreTime } from './clock.ts';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';
import { findAuditEvents } from '../src/modules/auth/account.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { LOGIN_ATTEMPTS_PER_IP, createAuthRouter } from '../src/modules/auth/routes.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';

const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');

const PASSWORD = 'dev-fuel-slip';
const NEW_PASSWORD = 'fleet-route-42';
const WRONG_PASSWORD = 'wrong-password-1';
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

type ErrorBody = { error: { code: string; message: string } };

function errorOf(body: ErrorBody): { code: string; message: string } {
  return { code: body.error.code, message: body.error.message };
}

describe('auth routes', () => {
  let container: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSession: (() => void) | undefined;
  let passwordHash = '';
  const clock = { now: Date.now() };

  beforeAll(async () => {
    freezeTime('2026-12-10T08:00:00.000Z');
    clock.now = Date.now();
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
        expressApp.use(
          '/api/auth',
          createAuthRouter({ db: pool, totpKey: TOTP_KEY, now: () => new Date(clock.now) }),
        );
      },
    });
  }, 180_000);

  afterAll(async () => {
    restoreTime();
    closeSession?.();
    await pool.end();
    await container.stop();
  });

  async function insertUser(input: {
    name: string;
    email: string;
    role: 'driver' | 'finance' | 'admin';
    isActive?: boolean;
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, $5, true)
       RETURNING id`,
      [input.name, input.email, input.role, passwordHash, input.isActive ?? true],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error('user insert returned no id');
    }
    return id;
  }

  function postLogin(email: string, password: string, ip: string) {
    return request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', ip)
      .set('User-Agent', 'FuelSlipTest/1')
      .send({ email, password });
  }

  it('rejects a signed-out current user', async () => {
    const me = await request(app).get('/api/auth/me');
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('refuses a login body that contains a role or a driver id', async () => {
    const withRole = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', '198.51.100.2')
      .send({ email: 'driver.long@example.com', password: PASSWORD, role: 'admin' });
    expect(withRole.status).toBe(400);
    expect(withRole.body.error.code).toBe('VALIDATION');
    expect(withRole.body.error.requestId).toEqual(expect.any(String));
    expect(withRole.headers['set-cookie']).toBeUndefined();

    const withDriver = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', '198.51.100.3')
      .send({
        email: 'driver.long@example.com',
        password: PASSWORD,
        driverId: '11111111-1111-4111-8111-111111111111',
      });
    expect(withDriver.status).toBe(400);
    expect(withDriver.body.error.code).toBe('VALIDATION');
    expect(withDriver.headers['set-cookie']).toBeUndefined();
  });

  it('rejects a password that is too long before hashing it', async () => {
    const started = performance.now();
    const response = await postLogin('driver.long@example.com', 'x'.repeat(201), '198.51.100.1');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION');
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('signs in, returns the profile, and signs out', async () => {
    await insertUser({ name: 'Sam Ndlovu', email: 'sam.ndlovu@example.com', role: 'driver' });
    await insertUser({ name: 'Finance One', email: 'finance.login@example.com', role: 'finance' });

    const agent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const loggedIn = await agent
      .post('/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.10')
      .set('User-Agent', 'FuelSlipTest/1')
      .send({ email: 'SAM.NDLOVU@example.com', password: PASSWORD });
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body).toMatchObject({
      name: 'Sam Ndlovu',
      role: 'driver',
      mustChangePassword: true,
      mfaRequired: false,
      mfaEnrolled: false,
    });
    expect(loggedIn.body.passwordHash).toBeUndefined();

    const me = await agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ id: loggedIn.body.id, role: 'driver' });

    const finance = await postLogin('finance.login@example.com', PASSWORD, '198.51.100.11');
    expect(finance.status).toBe(200);
    expect(finance.body.mfaRequired).toBe(true);
    expect(finance.body.mfaEnrolled).toBe(false);

    const loggedOut = await agent.post('/api/auth/logout').send({});
    expect(loggedOut.status).toBe(204);
    const after = await agent.get('/api/auth/me');
    expect(after.status).toBe(401);
  });

  it('uses the same error for a wrong password and an unknown email', async () => {
    const id = await insertUser({
      name: 'Wrong Path',
      email: 'wrong.path@example.com',
      role: 'driver',
    });
    const wrongStarted = performance.now();
    const wrong = await postLogin('wrong.path@example.com', WRONG_PASSWORD, '198.51.100.20');
    const wrongMs = performance.now() - wrongStarted;
    const unknownStarted = performance.now();
    const unknown = await postLogin('nobody@example.com', WRONG_PASSWORD, '198.51.100.20');
    const unknownMs = performance.now() - unknownStarted;

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(errorOf(wrong.body as ErrorBody)).toEqual({
      code: 'INVALID_CREDENTIALS',
      message: 'Email or password is incorrect. Check both and try again.',
    });
    expect(errorOf(unknown.body as ErrorBody)).toEqual(errorOf(wrong.body as ErrorBody));
    expect(unknownMs).toBeGreaterThan(wrongMs * 0.33);
    expect(wrongMs).toBeGreaterThan(unknownMs * 0.33);

    const failed = (await findAuditEvents(pool, id)).filter((row) => row.action === 'login_failed');
    expect(failed).toHaveLength(1);
    const row = failed[0];
    expect(row?.action).toBe('login_failed');
    expect(row?.ip).toBe('198.51.100.20');
    expect(JSON.stringify(row)).not.toContain(WRONG_PASSWORD);
  });

  it('returns an IPv6 audit address without a netmask', async () => {
    const email = 'ipv6.user@example.com';
    const id = await insertUser({ name: 'Ipv Six', email, role: 'driver' });
    const failed = await postLogin(email, WRONG_PASSWORD, '2001:db8::1');
    expect(failed.status).toBe(401);
    const events = await findAuditEvents(pool, id);
    expect(events[0]?.ip).toBe('2001:db8::1');
    expect(events[0]?.ip?.includes('/')).toBe(false);
  });

  it('locks the account on the fifth failure and allows sign-in after the lock ends', async () => {
    const email = 'locked.user@example.com';
    const id = await insertUser({ name: 'Locked User', email, role: 'driver' });
    const ip = '198.51.100.30';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await postLogin(email, WRONG_PASSWORD, ip);
      expect(failed.status).toBe(401);
    }
    const locked = await postLogin(email, WRONG_PASSWORD, ip);
    expect(locked.status).toBe(429);
    expect(locked.body.error.message).toBe(
      'Email or password is incorrect. Check both and try again.',
    );
    expect(Number(locked.headers['retry-after'])).toBe(60);

    const row = await pool.query<{ failed_attempts: number; locked_until: Date | null }>(
      `SELECT failed_attempts, locked_until FROM users WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]?.failed_attempts).toBe(5);
    expect(row.rows[0]?.locked_until).toBeTruthy();

    advanceTime(60_001);
    clock.now = Date.now();
    const recovered = await postLogin(email, PASSWORD, ip);
    expect(recovered.status).toBe(200);
    const cleared = await pool.query<{ failed_attempts: number; locked_until: Date | null }>(
      `SELECT failed_attempts, locked_until FROM users WHERE id = $1`,
      [id],
    );
    expect(cleared.rows[0]?.failed_attempts).toBe(0);
    expect(cleared.rows[0]?.locked_until).toBeNull();

    const success = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log WHERE actor_id = $1 AND action = 'login_success'`,
      [id],
    );
    expect(success.rows[0]?.n).toBe(1);
  });

  it('counts two overlapping wrong passwords past the lock', async () => {
    const email = 'race.user@example.com';
    const id = await insertUser({ name: 'Race User', email, role: 'driver' });
    await pool.query(`UPDATE users SET failed_attempts = 4 WHERE id = $1`, [id]);
    const [first, second] = await Promise.all([
      postLogin(email, WRONG_PASSWORD, '198.51.100.41'),
      postLogin(email, WRONG_PASSWORD, '198.51.100.42'),
    ]);
    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    const row = await pool.query<{ failed_attempts: number; locked_until: Date | null }>(
      `SELECT failed_attempts, locked_until FROM users WHERE id = $1`,
      [id],
    );
    expect(row.rows[0]?.failed_attempts).toBe(6);
    expect(row.rows[0]?.locked_until).toBeTruthy();
    const locked = await postLogin(email, WRONG_PASSWORD, '198.51.100.43');
    expect(locked.status).toBe(429);
  });

  it('does not sign in an inactive user who knows the password', async () => {
    await insertUser({
      name: 'Inactive User',
      email: 'inactive.user@example.com',
      role: 'driver',
      isActive: false,
    });
    const response = await postLogin('inactive.user@example.com', PASSWORD, '198.51.100.31');
    expect(response.status).toBe(401);
    expect(response.body.error).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      message: 'Email or password is incorrect. Check both and try again.',
    });
  });

  it('limits the 21st login from one address', async () => {
    const ip = '198.51.100.40';
    for (let attempt = 0; attempt < LOGIN_ATTEMPTS_PER_IP; attempt += 1) {
      const response = await postLogin('not-an-email', 'x', ip);
      expect(response.status).toBe(400);
    }
    const limited = await postLogin('not-an-email', 'x', ip);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    const otherAddress = await postLogin('not-an-email', 'x', '198.51.100.41');
    expect(otherAddress.status).toBe(400);
  });

  it('changes the password, keeps this session, and ends the others', async () => {
    const email = 'change.me@example.com';
    const id = await insertUser({ name: 'Sam Ndlovu', email, role: 'driver' });
    const ip = '198.51.100.50';
    const current = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const other = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const first = await current
      .post('/api/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password: PASSWORD });
    const second = await other
      .post('/api/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password: PASSWORD });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const rejected = await current.post('/api/auth/change-password').send({
      currentPassword: 'not-the-password',
      newPassword: NEW_PASSWORD,
    });
    expect(rejected.status).toBe(401);

    const common = await current.post('/api/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: '1234567890',
    });
    expect(common.status).toBe(400);
    expect(common.body.error.code).toBe('COMMON_PASSWORD');

    const changed = await current.post('/api/auth/change-password').send({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.status).toBe(200);
    expect(changed.body.mustChangePassword).toBe(false);
    expect(changed.body.passwordHash).toBeUndefined();

    expect((await other.get('/api/auth/me')).status).toBe(401);
    const stillHere = await current.get('/api/auth/me');
    expect(stillHere.status).toBe(200);
    expect(stillHere.body.mustChangePassword).toBe(false);

    const oldPassword = await postLogin(email, PASSWORD, '198.51.100.51');
    expect(oldPassword.status).toBe(401);
    const newPassword = await postLogin(email, NEW_PASSWORD, '198.51.100.52');
    expect(newPassword.status).toBe(200);

    const audit = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log
       WHERE actor_id = $1 AND action = 'password_changed'`,
      [id],
    );
    expect(audit.rows[0]?.n).toBe(1);
    const leaked = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_log
       WHERE actor_id = $1 AND (before::text LIKE $2 OR after::text LIKE $2 OR reason LIKE $2)`,
      [id, `%${NEW_PASSWORD}%`],
    );
    expect(leaked.rows[0]?.n).toBe(0);
  });
});
