import { startPostgres, type TestPostgres } from './containers.ts';
import express, { type Express } from 'express';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advanceTime, freezeTime, restoreTime, setTime } from './clock.ts';
import {
  clearSessionReadCache,
  createSessionStore,
  destroyAllSessionsForUser,
  enforceSessionLifetime,
  establishLoginSession,
  SESSION_READ_CACHE_MS,
  sessionContentsUnchanged,
  sessionMiddleware,
  sessionWriteNeeded,
  shouldRefreshLastSeen,
  snapshotSession,
  type SessionSettings,
} from '../src/modules/auth/session.ts';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const KEPT_ID = '33333333-3333-4333-8333-333333333333';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * MINUTE,
  staffAbsoluteMs: 8 * HOUR,
};

describe('sessions', () => {
  let container: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeStore: (() => void) | undefined;
  let holdRelease: Promise<void> = Promise.resolve();
  let releaseHold: (() => void) | undefined;
  let holdStarted: (() => void) | undefined;
  const clock = { now: Date.now() };

  beforeAll(async () => {
    freezeTime('2026-12-10T08:00:00.000Z');
    clock.now = Date.now();
    container = await startPostgres();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    const store = createSessionStore(pool);
    closeStore = () => {
      store.close();
    };
    app = express();
    app.use(express.json());
    app.use(sessionMiddleware(store, settings));
    app.use(enforceSessionLifetime(settings, () => clock.now));
    app.post('/start', (req, res) => {
      req.session.lastSeen = clock.now;
      res.json({ id: req.sessionID });
    });
    app.post('/login/:role', async (req, res) => {
      const role = req.params.role;
      if (role !== 'driver' && role !== 'finance') {
        res.status(400).end();
        return;
      }
      const before = req.sessionID;
      const id = req.header('x-user-id') ?? USER_ID;
      await establishLoginSession(req, { id, role, mfaVerified: false }, clock.now);
      res.json({ before, after: req.sessionID });
    });
    app.get('/me', (req, res) => {
      if (!req.session.user) {
        res.status(401).json({ ok: false });
        return;
      }
      res.json(req.session.user);
    });
    app.get('/seen', (req, res) => {
      res.json({ lastSeen: req.session.lastSeen ?? null });
    });
    app.post('/verify-mfa', (req, res) => {
      if (!req.session.user) {
        res.status(401).end();
        return;
      }
      req.session.user = { ...req.session.user, mfaVerified: true };
      res.status(204).end();
    });
    app.post('/logout', (req, res, next) => {
      req.session.destroy((error) => {
        if (error) {
          next(error);
          return;
        }
        res.status(204).end();
      });
    });
    app.get('/stream', (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      holdStarted?.();
      const release = holdRelease;
      void release.then(() => {
        res.end('ok');
      });
    });
    app.get('/hold', (req, res) => {
      holdStarted?.();
      const release = holdRelease;
      void release.then(() => {
        res.json({ id: req.session.user?.id ?? null });
      });
    });
  }, 180_000);

  afterAll(async () => {
    restoreTime();
    closeStore?.();
    await pool.end();
    await container.stop();
  });

  it('lets the other process read the session as soon as login returns', async () => {
    const otherStore = createSessionStore(pool);
    const other = express();
    other.use(sessionMiddleware(otherStore, settings));
    other.use(enforceSessionLifetime(settings, () => clock.now));
    other.get('/me', (req, res) => {
      if (!req.session.user) {
        res.status(401).json({ ok: false });
        return;
      }
      res.json(req.session.user);
    });
    try {
      const loggedIn = await request(app).post('/login/driver');
      const setCookie = loggedIn.headers['set-cookie'];
      const cookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      expect(cookie).toBeTruthy();
      const me = await request(other)
        .get('/me')
        .set('Cookie', cookie ?? '');
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ id: USER_ID, role: 'driver', mfaVerified: false });
    } finally {
      otherStore.close();
    }
  });

  it('changes the session id when a login is stored', async () => {
    const agent = request.agent(app);
    const started = await agent.post('/start');
    const loggedIn = await agent.post('/login/finance');
    expect(loggedIn.body.before).toBe(started.body.id);
    expect(loggedIn.body.after).not.toBe(started.body.id);
    const setCookie = loggedIn.headers['set-cookie'];
    const cookie = Array.isArray(setCookie) ? setCookie.join(';') : '';
    expect(cookie).toContain('fsid=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    const me = await agent.get('/me');
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: false });
  });

  it('does not rewrite lastSeen on a request inside thirty seconds', async () => {
    expect(shouldRefreshLastSeen(1_000, 30_999)).toBe(false);
    expect(shouldRefreshLastSeen(1_000, 31_000)).toBe(true);
    const driver = request.agent(app);
    await driver.post('/login/driver');
    const first = await driver.get('/seen');
    expect(first.status).toBe(200);
    clock.now += 5_000;
    const second = await driver.get('/seen');
    expect(second.body.lastSeen).toBe(first.body.lastSeen);
    clock.now += 30_000;
    const third = await driver.get('/seen');
    expect(third.body.lastSeen).toBe(clock.now);
  });

  it('does not rewrite the session row when only the rolling cookie changed', async () => {
    const same = {
      cookie: { originalMaxAge: 1 },
      user: { id: USER_ID, role: 'driver' as const, mfaVerified: false },
      createdAt: 10,
      lastSeen: 20,
    };
    expect(
      sessionContentsUnchanged(same, {
        ...same,
        cookie: { originalMaxAge: 2 },
      }),
    ).toBe(true);
    expect(sessionContentsUnchanged(same, { ...same, lastSeen: 21 })).toBe(false);
    expect(sessionWriteNeeded(undefined, same)).toBe(true);
    expect(
      sessionWriteNeeded(same, {
        ...same,
        cookie: { originalMaxAge: 2 },
      }),
    ).toBe(false);
    expect(sessionWriteNeeded(same, { ...same, lastSeen: 21 })).toBe(true);
    const copied = snapshotSession(same);
    copied.lastSeen = 99;
    expect(same.lastSeen).toBe(20);
    expect(copied.lastSeen).toBe(99);
    expect(
      sessionContentsUnchanged(same, {
        ...same,
        user: { ...same.user, mfaVerified: true },
      }),
    ).toBe(false);

    const cookieUser = '44444444-4444-4444-8444-444444444444';
    clock.now = Date.now();
    const driver = request.agent(app);
    await driver.post('/login/driver').set('x-user-id', cookieUser);
    const before = await pool.query<{ xmin: string }>(
      `SELECT xmin::text AS xmin FROM "session" WHERE sess->'user'->>'id' = $1`,
      [cookieUser],
    );
    const seen = await driver.get('/seen');
    expect(seen.status).toBe(200);
    const afterCookie = await pool.query<{ xmin: string }>(
      `SELECT xmin::text AS xmin FROM "session" WHERE sess->'user'->>'id' = $1`,
      [cookieUser],
    );
    expect(afterCookie.rows[0]?.xmin).toBe(before.rows[0]?.xmin);
    // WHY: the later idle test moves Date and then copies it onto clock.now. Adding only
    // to clock.now would leave Date behind, and thirty-one minutes would no longer pass
    // the staff idle window.
    advanceTime(30_000);
    clock.now = Date.now();
    const refreshed = await driver.get('/seen');
    expect(refreshed.body.lastSeen).toBe(clock.now);
    const afterSeen = await pool.query<{ xmin: string }>(
      `SELECT xmin::text AS xmin FROM "session" WHERE sess->'user'->>'id' = $1`,
      [cookieUser],
    );
    expect(afterSeen.rows[0]?.xmin).not.toBe(before.rows[0]?.xmin);
  });

  it('rejects an idle staff session and keeps a driver inside twelve hours', async () => {
    const staff = request.agent(app);
    await staff.post('/login/finance');
    advanceTime(31 * MINUTE);
    clock.now = Date.now();
    const staffMe = await staff.get('/me');
    expect(staffMe.status).toBe(401);
    expect(staffMe.body.error.code).toBe('SESSION_EXPIRED');

    const driver = request.agent(app);
    await driver.post('/login/driver');
    const driverMe = await driver.get('/me');
    expect(driverMe.status).toBe(200);
    advanceTime(12 * HOUR + 1);
    clock.now = Date.now();
    const driverLater = await driver.get('/me');
    expect(driverLater.status).toBe(401);
  });

  it('rejects a session past the absolute lifetime', async () => {
    const staff = request.agent(app);
    await staff.post('/login/finance');
    advanceTime(8 * HOUR + MINUTE);
    clock.now = Date.now();
    const staffMe = await staff.get('/me');
    expect(staffMe.status).toBe(401);

    const driver = request.agent(app);
    await driver.post('/login/driver');
    advanceTime(7 * 24 * HOUR + MINUTE);
    clock.now = Date.now();
    const driverMe = await driver.get('/me');
    expect(driverMe.status).toBe(401);
  });

  it('does not let a request that started before sign-out restore the old session', async () => {
    holdRelease = new Promise((resolve) => {
      releaseHold = resolve;
    });
    const finance = await request(app).post('/login/finance');
    const financeCookie = cookieHeader(finance.headers['set-cookie']);
    const started = new Promise<void>((resolve) => {
      holdStarted = resolve;
    });
    const heldDone = request(app)
      .get('/hold')
      .set('Cookie', financeCookie)
      .then((response) => response);
    await started;
    await request(app).post('/logout').set('Cookie', financeCookie);
    const driver = await request(app).post('/login/driver').set('Cookie', financeCookie);
    releaseHold?.();
    await heldDone;
    const me = await request(app)
      .get('/me')
      .set('Cookie', cookieHeader(driver.headers['set-cookie']));
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: USER_ID, role: 'driver', mfaVerified: false });
    const stale = await request(app).get('/me').set('Cookie', financeCookie);
    expect(stale.status).toBe(401);
  });

  it('keeps serving after a streamed response finishes on a session that was signed out', async () => {
    holdRelease = new Promise((resolve) => {
      releaseHold = resolve;
    });
    const driver = await request(app).post('/login/driver');
    const cookie = cookieHeader(driver.headers['set-cookie']);
    const started = new Promise<void>((resolve) => {
      holdStarted = resolve;
    });
    const streamed = request(app)
      .get('/stream')
      .set('Cookie', cookie)
      .then((response) => response);
    await started;
    await request(app).post('/logout').set('Cookie', cookie);
    releaseHold?.();
    const response = await streamed;
    expect(response.status).toBe(200);
    const again = await request(app).post('/login/driver');
    expect(again.status).toBe(200);
  });

  it('does not let a request that started before the authenticator code clear the verified session', async () => {
    holdRelease = new Promise((resolve) => {
      releaseHold = resolve;
    });
    const finance = await request(app).post('/login/finance');
    const cookie = cookieHeader(finance.headers['set-cookie']);
    const started = new Promise<void>((resolve) => {
      holdStarted = resolve;
    });
    const heldDone = request(app)
      .get('/hold')
      .set('Cookie', cookie)
      .then((response) => response);
    await started;
    const verified = await request(app).post('/verify-mfa').set('Cookie', cookie);
    expect(verified.status).toBe(204);
    releaseHold?.();
    await heldDone;
    const me = await request(app).get('/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: true });
  });

  it('reads a session row changed by SQL as soon as the read cache is cleared', async () => {
    const store = createSessionStore(pool, { cacheReads: true });
    const cached = express();
    cached.use(express.json());
    cached.use(sessionMiddleware(store, settings));
    cached.use(enforceSessionLifetime(settings, () => clock.now));
    cached.post('/login/finance', async (req, res) => {
      await establishLoginSession(
        req,
        { id: USER_ID, role: 'finance', mfaVerified: false },
        clock.now,
      );
      res.status(204).end();
    });
    cached.get('/me', (req, res) => {
      if (!req.session.user) {
        res.status(401).json({ ok: false });
        return;
      }
      res.json(req.session.user);
    });
    try {
      const loggedIn = await request(cached).post('/login/finance');
      const cookie = cookieHeader(loggedIn.headers['set-cookie']);
      const before = await request(cached).get('/me').set('Cookie', cookie);
      expect(before.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: false });
      await pool.query(
        `UPDATE "session"
         SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
         WHERE sess->'user'->>'id' = $1`,
        [USER_ID],
      );
      const cachedRead = await request(cached).get('/me').set('Cookie', cookie);
      expect(cachedRead.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: false });
      clearSessionReadCache();
      const fresh = await request(cached).get('/me').set('Cookie', cookie);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: true });
    } finally {
      store.close();
      clearSessionReadCache();
    }
  });

  it('reads a session row changed by SQL after the read cache expires', async () => {
    // WHY: later idle tests copy Date onto clock.now. Putting Date back to the start of
    // the file would leave clock.now hours ahead, and a staff session would look fresh.
    const frozen = new Date(Date.now()).toISOString();
    const store = createSessionStore(pool, { cacheReads: true });
    const cached = express();
    cached.use(express.json());
    cached.use(sessionMiddleware(store, settings));
    cached.use(enforceSessionLifetime(settings, () => clock.now));
    cached.post('/login/finance', async (req, res) => {
      await establishLoginSession(
        req,
        { id: USER_ID, role: 'finance', mfaVerified: false },
        clock.now,
      );
      res.status(204).end();
    });
    cached.get('/me', (req, res) => {
      if (!req.session.user) {
        res.status(401).json({ ok: false });
        return;
      }
      res.json(req.session.user);
    });
    try {
      const loggedIn = await request(cached).post('/login/finance');
      const cookie = cookieHeader(loggedIn.headers['set-cookie']);
      await request(cached).get('/me').set('Cookie', cookie);
      await pool.query(
        `UPDATE "session"
         SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
         WHERE sess->'user'->>'id' = $1`,
        [USER_ID],
      );
      advanceTime(SESSION_READ_CACHE_MS);
      const fresh = await request(cached).get('/me').set('Cookie', cookie);
      expect(fresh.status).toBe(200);
      expect(fresh.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: true });
    } finally {
      store.close();
      clearSessionReadCache();
      setTime(frozen);
    }
  });

  it('sees a session row changed by SQL when the read cache is off', async () => {
    const loggedIn = await request(app).post('/login/finance');
    const cookie = cookieHeader(loggedIn.headers['set-cookie']);
    await pool.query(
      `UPDATE "session"
       SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
       WHERE sess->'user'->>'id' = $1`,
      [USER_ID],
    );
    const me = await request(app).get('/me').set('Cookie', cookie);
    expect(me.status).toBe(200);
    expect(me.body).toEqual({ id: USER_ID, role: 'finance', mfaVerified: true });
  });

  it('deletes every active session for one user', async () => {
    const first = request.agent(app);
    const second = request.agent(app);
    await first.post('/login/driver').set('x-user-id', OTHER_ID);
    await second.post('/login/driver').set('x-user-id', KEPT_ID);
    const before = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "session" WHERE sess->'user'->>'id' = $1`,
      [OTHER_ID],
    );
    expect(before.rows[0]?.n).toBe(1);
    await destroyAllSessionsForUser(pool, OTHER_ID);
    const after = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM "session" WHERE sess->'user'->>'id' = $1`,
      [OTHER_ID],
    );
    expect(after.rows[0]?.n).toBe(0);
    expect((await first.get('/me')).status).toBe(401);
    expect((await second.get('/me')).status).toBe(200);
  });
});

function cookieHeader(setCookie: string[] | string | undefined): string {
  const value = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  return value?.split(';')[0] ?? '';
}
