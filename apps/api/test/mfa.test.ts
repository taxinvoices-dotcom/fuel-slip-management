import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import { generate } from 'otplib';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';
import { findAuditEvents, findUserById } from '../src/modules/auth/account.ts';
import { requireMfa } from '../src/modules/auth/mfa.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createAuthRouter } from '../src/modules/auth/routes.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';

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

type Agent = ReturnType<typeof request.agent>;

describe('authenticator enrolment', () => {
  let container: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSession: (() => void) | undefined;
  let passwordHash = '';
  let financeId = '';
  let financeAgent: Agent;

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
        expressApp.use('/api/auth', createAuthRouter({ db: pool, totpKey: TOTP_KEY }));
        expressApp.use(requireMfa(pool));
        expressApp.get('/api/finance/ping', (req, res) => {
          if (!req.session.user) {
            res.status(401).json({ error: { code: 'UNAUTHENTICATED' } });
            return;
          }
          res.status(200).json({ ok: true });
        });
        expressApp.get('/assets/challenge.css', (_req, res) => {
          res.type('css').send('.mfa-challenge-form{display:grid}');
        });
      },
    });
  }, 180_000);

  afterAll(async () => {
    closeSession?.();
    await pool.end();
    await container.stop();
  });

  async function insertUser(input: {
    name: string;
    email: string;
    role: 'driver' | 'finance' | 'admin';
  }): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, true, false)
       RETURNING id`,
      [input.name, input.email, input.role, passwordHash],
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

  it('rejects a finance page before enrolment and accepts a generated code once', async () => {
    financeId = await insertUser({
      name: 'Finance Mfa',
      email: 'finance.mfa@example.com',
      role: 'finance',
    });
    financeAgent = request.agent(app).set('Origin', TEST_APP_ORIGIN);

    const signedOut = await request(app).get('/api/finance/ping');
    expect(signedOut.status).toBe(401);

    const loggedIn = await login(financeAgent, 'finance.mfa@example.com', '203.0.113.10');
    expect(loggedIn.status).toBe(200);
    expect(loggedIn.body.mfaRequired).toBe(true);
    expect(loggedIn.body.mfaEnrolled).toBe(false);

    const blocked = await financeAgent.get('/api/finance/ping');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('MFA_ENROLMENT_REQUIRED');

    const setup = await financeAgent.post('/api/auth/mfa/setup').send({});
    expect(setup.status).toBe(200);
    expect(setup.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(setup.body.qrCode).toMatch(/^data:image\/png;base64,/);
    const secret = new URL(setup.body.otpauthUrl as string).searchParams.get('secret');
    expect(secret).toBeTruthy();

    const code = await generate({ secret: secret ?? '' });
    const verified = await financeAgent.post('/api/auth/mfa/verify').send({ code });
    expect(verified.status).toBe(200);
    expect(verified.body.backupCodes).toHaveLength(10);

    const stored = await pool.query<{ totp_secret_enc: string; totp_enabled: boolean }>(
      `SELECT totp_secret_enc, totp_enabled FROM users WHERE id = $1`,
      [financeId],
    );
    const ciphertext = stored.rows[0]?.totp_secret_enc ?? '';
    expect(stored.rows[0]?.totp_enabled).toBe(true);
    expect(ciphertext.startsWith('v1.')).toBe(true);
    expect(ciphertext.includes(secret ?? '')).toBe(false);

    const reused = await financeAgent.post('/api/auth/mfa/verify').send({ code });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('CODE_REUSED');

    const open = await financeAgent.get('/api/finance/ping');
    expect(open.status).toBe(200);

    await financeAgent.post('/api/auth/logout').send({});
    const again = await login(financeAgent, 'finance.mfa@example.com', '203.0.113.11');
    expect(again.status).toBe(200);
    const challengeRequired = await financeAgent.get('/api/finance/ping');
    expect(challengeRequired.status).toBe(403);
    expect(challengeRequired.body.error.code).toBe('MFA_CHALLENGE_REQUIRED');
    // WHY: the challenge screen cannot load its stylesheet if this check treats every path
    // as an API call. The password step has already set the session cookie.
    const stylesheet = await financeAgent.get('/assets/challenge.css');
    expect(stylesheet.status).toBe(200);
    expect(stylesheet.headers['content-type']).toMatch(/^text\/css/);

    const backupCodes = verified.body.backupCodes as string[];
    const firstBackup = backupCodes[0] ?? '';
    const passed = await financeAgent
      .post('/api/auth/mfa/challenge')
      .send({ backupCode: firstBackup });
    expect(passed.status).toBe(200);
    const afterChallenge = await financeAgent.get('/api/finance/ping');
    expect(afterChallenge.status).toBe(200);

    const burned = await financeAgent
      .post('/api/auth/mfa/challenge')
      .send({ backupCode: firstBackup });
    expect(burned.status).toBe(401);
    expect(burned.body.error.code).toBe('INVALID_CREDENTIALS');
    const used = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM mfa_backup_code WHERE user_id = $1 AND used_at IS NOT NULL`,
      [financeId],
    );
    expect(used.rows[0]?.count).toBe('1');
  });

  it('refuses a wrong code and leaves the factor off', async () => {
    await insertUser({
      name: 'Finance Wrong',
      email: 'finance.wrong@example.com',
      role: 'finance',
    });
    const agent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    await login(agent, 'finance.wrong@example.com', '203.0.113.12');
    const setup = await agent.post('/api/auth/mfa/setup').send({});
    expect(setup.status).toBe(200);
    const rejected = await agent.post('/api/auth/mfa/verify').send({ code: '000000' });
    expect(rejected.status).toBe(401);
    expect(rejected.body.error.code).toBe('INVALID_CREDENTIALS');
    const row = await pool.query<{ totp_enabled: boolean }>(
      `SELECT totp_enabled FROM users WHERE email = 'finance.wrong@example.com'`,
      [],
    );
    expect(row.rows[0]?.totp_enabled).toBe(false);
    const failed = await pool.query(
      `SELECT action FROM audit_log
       WHERE action = 'mfa_failed'
         AND entity_id = (SELECT id::text FROM users WHERE email = 'finance.wrong@example.com')`,
    );
    expect(failed.rowCount).toBe(1);
  });

  it('rate-limits the challenge and counts five failures toward the lock', async () => {
    const lockId = await insertUser({
      name: 'Finance Lock',
      email: 'finance.lock@example.com',
      role: 'finance',
    });
    const agent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    await login(agent, 'finance.lock@example.com', '203.0.113.13');
    const setup = await agent.post('/api/auth/mfa/setup').send({});
    const secret = new URL(setup.body.otpauthUrl as string).searchParams.get('secret');
    const code = await generate({ secret: secret ?? '' });
    const verified = await agent.post('/api/auth/mfa/verify').send({ code });
    expect(verified.status).toBe(200);
    await agent.post('/api/auth/logout').send({});
    await login(agent, 'finance.lock@example.com', '203.0.113.14');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await agent.post('/api/auth/mfa/challenge').send({ code: '111111' });
      expect(wrong.status).toBe(401);
      expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    }
    const limited = await agent.post('/api/auth/mfa/challenge').send({ code: '111111' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    const user = await findUserById(pool, lockId);
    expect(user?.failedAttempts).toBe(5);
    expect(user?.lockedUntil).not.toBeNull();
  });

  it('lets an admin reset the factor and end that user sessions', async () => {
    // WHY: shuffle can run this case before the enrolment case. The reset has to enrol
    // its own finance user, or the request sends an empty id and the route returns 400.
    const targetId = await insertUser({
      name: 'Finance Reset',
      email: 'finance.reset@example.com',
      role: 'finance',
    });
    const target = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    await login(target, 'finance.reset@example.com', '203.0.113.17');
    const setup = await target.post('/api/auth/mfa/setup').send({});
    const secret = new URL(setup.body.otpauthUrl as string).searchParams.get('secret');
    const code = await generate({ secret: secret ?? '' });
    const verified = await target.post('/api/auth/mfa/verify').send({ code });
    expect(verified.status).toBe(200);

    const adminId = await insertUser({
      name: 'Admin Mfa',
      email: 'admin.mfa@example.com',
      role: 'admin',
    });
    const admin = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    const loggedIn = await login(admin, 'admin.mfa@example.com', '203.0.113.15');
    expect(loggedIn.status).toBe(200);

    const reset = await admin.post('/api/auth/mfa/reset').send({ userId: targetId });
    expect(reset.status).toBe(204);

    const signedOut = await target.get('/api/auth/me');
    expect(signedOut.status).toBe(401);
    const adminStillIn = await admin.get('/api/auth/me');
    expect(adminStillIn.status).toBe(200);

    const row = await pool.query<{ totp_enabled: boolean; totp_secret_enc: string | null }>(
      `SELECT totp_enabled, totp_secret_enc FROM users WHERE id = $1`,
      [targetId],
    );
    expect(row.rows[0]?.totp_enabled).toBe(false);
    expect(row.rows[0]?.totp_secret_enc).toBeNull();

    const events = await findAuditEvents(pool, adminId);
    expect(events.some((event) => event.action === 'mfa_reset')).toBe(true);
    const resetRow = await pool.query<{ entity_id: string }>(
      `SELECT entity_id::text AS entity_id FROM audit_log WHERE action = 'mfa_reset' AND actor_id = $1`,
      [adminId],
    );
    expect(resetRow.rows[0]?.entity_id).toBe(targetId);

    const badId = await admin.post('/api/auth/mfa/reset').send({ userId: 'nope' });
    expect(badId.status).toBe(400);
    const missing = await admin
      .post('/api/auth/mfa/reset')
      .send({ userId: '11111111-1111-4111-8111-111111111111' });
    expect(missing.status).toBe(404);
    const financeIdForReset = await insertUser({
      name: 'Finance Cannot Reset',
      email: 'finance.cannot.reset@example.com',
      role: 'finance',
    });
    const finance = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    await login(finance, 'finance.cannot.reset@example.com', '203.0.113.18');
    const financeSetup = await finance.post('/api/auth/mfa/setup').send({});
    const financeSecret = new URL(financeSetup.body.otpauthUrl as string).searchParams.get(
      'secret',
    );
    const financeCode = await generate({ secret: financeSecret ?? '' });
    const financeVerified = await finance.post('/api/auth/mfa/verify').send({ code: financeCode });
    expect(financeVerified.status).toBe(200);
    const financeReset = await finance
      .post('/api/auth/mfa/reset')
      .send({ userId: financeIdForReset });
    expect(financeReset.status).toBe(403);
    expect(financeReset.body.error.code).toBe('FORBIDDEN');
  });

  it('does not ask a driver to enrol', async () => {
    await insertUser({ name: 'Driver Mfa', email: 'driver.mfa@example.com', role: 'driver' });
    const agent = request.agent(app).set('Origin', TEST_APP_ORIGIN);
    await login(agent, 'driver.mfa@example.com', '203.0.113.16');
    const page = await agent.get('/api/finance/ping');
    expect(page.status).toBe(200);
    const setup = await agent.post('/api/auth/mfa/setup').send({});
    expect(setup.status).toBe(403);
    expect(setup.body.error.code).toBe('FORBIDDEN');
  });
});
