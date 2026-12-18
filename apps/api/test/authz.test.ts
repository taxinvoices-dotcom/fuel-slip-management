import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity, unusedPhotoStorage } from './app-security.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import {
  listRoutes,
  mountRouter,
  resetActiveUserCache,
  route,
  setActiveUserClock,
} from '../src/middleware/authz.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createAuthRouter } from '../src/modules/auth/routes.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { ACTORS, authzMatrix, type Actor } from './authz-matrix.ts';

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

describe('authorisation matrix', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let app: Express;
  let cacheApp: Express;
  let closeSession: (() => void) | undefined;
  let closeCacheSession: (() => void) | undefined;
  let passwordHash = '';
  let driverId = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    container = await new PostgreSqlContainer('postgres:16').start();
    await runMigrations(container.getConnectionUri(), 'up');
    pool = new Pool({ connectionString: container.getConnectionUri() });
    await pool.query('SELECT 1');
    const sessions = createSession(pool, settings);
    const cacheSessions = createSession(pool, settings);
    closeSession = () => {
      sessions.close();
    };
    closeCacheSession = () => {
      cacheSessions.close();
    };
    const totpKey = TOTP_KEY;
    app = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey, storage: unusedPhotoStorage });
      },
    });
    const cacheAuth = createAuthRouter({ db: pool, totpKey });
    route(cacheAuth, 'get', '/session-check', 'authenticated', pool, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    cacheApp = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: cacheSessions.handle,
      mount: (expressApp) => {
        mountRouter(expressApp, '/api/auth', cacheAuth);
      },
    });
    driverId = await insertUser('Driver Authz', 'driver.authz@example.com', 'driver');
    await insertUser('Finance Authz', 'finance.authz@example.com', 'finance');
    await insertUser('Admin Authz', 'admin.authz@example.com', 'admin');
  }, 180_000);

  afterAll(async () => {
    resetActiveUserCache();
    closeSession?.();
    closeCacheSession?.();
    await pool.end();
    await container.stop();
  });

  async function insertUser(name: string, email: string, role: Actor): Promise<string> {
    if (role === 'anonymous') {
      throw new Error('anonymous is not a database role');
    }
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

  function login(agent: Agent, email: string) {
    return agent
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', '203.0.113.40')
      .send({ email, password: PASSWORD });
  }

  it('fails when a mounted route has no policy', () => {
    const missing = listRoutes(app).filter((entry) => entry.policy === undefined);
    expect(missing).toEqual([]);
  });

  it('matches the authorisation matrix for every mounted route', async () => {
    const listed = listRoutes(app);
    const ids = listed.map((entry) => `${entry.method} ${entry.path}`).sort();
    expect(ids).toEqual(Object.keys(authzMatrix).sort());

    const agents: Record<Actor, Agent> = {
      anonymous: request.agent(app).set('Origin', TEST_APP_ORIGIN),
      driver: request.agent(app).set('Origin', TEST_APP_ORIGIN),
      finance: request.agent(app).set('Origin', TEST_APP_ORIGIN),
      admin: request.agent(app).set('Origin', TEST_APP_ORIGIN),
    };
    expect((await login(agents.driver, 'driver.authz@example.com')).status).toBe(200);
    expect((await login(agents.finance, 'finance.authz@example.com')).status).toBe(200);
    expect((await login(agents.admin, 'admin.authz@example.com')).status).toBe(200);

    const ordered = [...listed].sort((left, right) => {
      if (left.path.endsWith('/logout')) {
        return 1;
      }
      if (right.path.endsWith('/logout')) {
        return -1;
      }
      return 0;
    });

    for (const actor of ACTORS) {
      for (const entry of ordered) {
        const key = `${entry.method} ${entry.path}`;
        const expected = authzMatrix[key]?.[actor];
        const call =
          entry.method === 'GET'
            ? agents[actor].get(entry.path)
            : entry.method === 'PATCH'
              ? agents[actor].patch(entry.path).send({})
              : agents[actor].post(entry.path).send({});
        const response = await call;
        expect(response.status, `${actor} ${key}`).toBe(expected);
        if (expected === 401) {
          expect(response.body.error.code).toBe('UNAUTHENTICATED');
        }
        if (expected === 403 && response.body.error.code === 'FORBIDDEN') {
          expect(response.body.error.message).toBe('You cannot do that.');
        }
        if (expected === 403 && response.body.error.code !== 'FORBIDDEN') {
          expect(response.body.error.code, `${actor} ${key}`).toBe('MFA_ENROLMENT_REQUIRED');
        }
      }
    }
  });

  it('still accepts a disabled user until the one-minute cache ends', async () => {
    resetActiveUserCache();
    const agent = request.agent(cacheApp).set('Origin', TEST_APP_ORIGIN);
    try {
      expect((await login(agent, 'driver.authz@example.com')).status).toBe(200);
      expect((await agent.get('/api/auth/session-check')).status).toBe(200);

      await pool.query(`UPDATE users SET is_active = false WHERE id = $1`, [driverId]);
      expect((await agent.get('/api/auth/session-check')).status).toBe(200);

      setActiveUserClock(() => Date.now() + 61_000);
      const blocked = await agent.get('/api/auth/session-check');
      expect(blocked.status).toBe(401);
      expect(blocked.body.error.code).toBe('UNAUTHENTICATED');
    } finally {
      await pool.query(`UPDATE users SET is_active = true WHERE id = $1`, [driverId]);
      resetActiveUserCache();
    }
  });
});
