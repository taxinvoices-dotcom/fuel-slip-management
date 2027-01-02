import type { UserRole } from '@fsms/shared';
import connectPgSimple from 'connect-pg-simple';
import type { Request, RequestHandler } from 'express';
import session from 'express-session';
import type { Pool } from 'pg';
import { errorBody } from '../../lib/errors.ts';

const PRUNE_INTERVAL_SECONDS = 15 * 60;

export type SessionAccount = {
  id: string;
  role: UserRole;
  mfaVerified: boolean;
};

export type SessionLifetimes = {
  driverIdleMs: number;
  driverAbsoluteMs: number;
  staffIdleMs: number;
  staffAbsoluteMs: number;
};

export type SessionSettings = SessionLifetimes & {
  sessionSecret: string;
  cookieName: string;
  secureCookie: boolean;
};

declare module 'express-session' {
  interface SessionData {
    user?: SessionAccount;
    createdAt?: number;
    lastSeen?: number;
  }
}

type SessionStore = session.Store & {
  close: () => void;
  wasDestroyed: (sid: string) => boolean;
};

const DESTROYED_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** A session row may be reused for this long. A delete is visible on the next request after it. */
export const SESSION_READ_CACHE_MS = 1_000;
const SESSION_READ_CACHE_MAX = 2_000;

export type SessionStoreOptions = {
  cacheReads?: boolean;
};

type CachedSessionRead = {
  expiresAt: number;
  sess: session.SessionData;
};

const sessionReads = new Map<string, CachedSessionRead>();

/**
 * WHY: disabling a person, resetting a password, or clearing an authenticator deletes the
 * session rows. A one-second read cache must not keep that person signed in after the delete.
 * The next request reads the database again.
 */
export function clearSessionReadCache(): void {
  sessionReads.clear();
}

/**
 * WHY: API tests mark the authenticator flag with SQL, and a cached unverified copy would
 * refuse the next finance request. Production keeps the one-second cache so a finance poll
 * does not read the session row on every request. An explicit flag still lets a test turn
 * the cache on and prove that a cleared cache sees the SQL write.
 */
function sessionReadCacheEnabled(options: SessionStoreOptions = {}): boolean {
  if (options.cacheReads !== undefined) {
    return options.cacheReads;
  }
  return process.env.NODE_ENV !== 'test';
}

function cachedSession(sid: string, now = Date.now()): session.SessionData | undefined {
  const hit = sessionReads.get(sid);
  if (hit === undefined) {
    return undefined;
  }
  if (hit.expiresAt <= now) {
    sessionReads.delete(sid);
    return undefined;
  }
  return JSON.parse(JSON.stringify(hit.sess)) as session.SessionData;
}

function rememberSessionRead(sid: string, sess: session.SessionData, now = Date.now()): void {
  if (sessionReads.size >= SESSION_READ_CACHE_MAX && !sessionReads.has(sid)) {
    const oldest = sessionReads.keys().next().value;
    if (oldest !== undefined) {
      sessionReads.delete(oldest);
    }
  }
  sessionReads.set(sid, {
    expiresAt: now + SESSION_READ_CACHE_MS,
    sess: JSON.parse(JSON.stringify(sess)) as session.SessionData,
  });
}

export function sessionCookie(settings: SessionSettings): {
  name: string;
  cookie: session.CookieOptions;
  rolling: true;
} {
  return {
    // WHY: production uses the __Host- prefix so the browser rejects the cookie unless
    // it is Secure, Path=/, and has no Domain. Development uses fsid because that prefix
    // also requires HTTPS.
    name: settings.cookieName,
    // WHY: rolling refreshes the cookie expiry on each response. The idle limit is still
    // lastSeen on the server, not the browser dropping the cookie.
    rolling: true,
    cookie: {
      // WHY: page script cannot read the session id, so an injected script cannot steal it.
      httpOnly: true,
      // WHY: production sends the cookie only over HTTPS. Local HTTP leaves this off so a
      // developer can sign in.
      secure: settings.secureCookie,
      // WHY: lax lets a link in a finance email open an existing session, and it withholds
      // the cookie on a cross-site POST.
      sameSite: 'lax',
      // WHY: the cookie is sent on every route. The __Host- prefix requires this path and
      // forbids a Domain attribute.
      path: '/',
      // WHY: maxAge is the driver absolute lifetime, the longest one. Staff are signed out
      // earlier by the server, not by the browser.
      maxAge: settings.driverAbsoluteMs,
    },
  };
}

/**
 * WHY: the session table comes from a migration. Letting the store create it would hide a
 * missing migration and might create the table as the wrong database role. The prune timer
 * deletes rows whose cookie expiry has passed. The middleware still rejects an idle session
 * immediately. Fifteen minutes is cleanup, not the idle limit.
 */
export function createSessionStore(pool: Pool, options: SessionStoreOptions = {}): SessionStore {
  const PgStore = connectPgSimple(session);
  const inner = new PgStore({
    pool,
    tableName: 'session',
    createTableIfMissing: false,
    pruneSessionInterval: PRUNE_INTERVAL_SECONDS,
  });
  return guardSessionStore(inner, pool, sessionReadCacheEnabled(options));
}

/**
 * WHY: a request that started before sign-out still holds the old session in memory. When it
 * finishes, the store would write that row again and the browser would receive the old
 * cookie. A finance poll could then replace a driver who signed in on the same phone.
 * Remembering the destroyed id makes that late write a no-op.
 */
function guardSessionStore(
  inner: session.Store & { close: () => void },
  pool: Pool,
  cacheReads: boolean,
): SessionStore {
  const destroyed = new Map<string, number>();
  const loaded = new Set<string>();
  // WHY: a finance poll saves the session on every response. Remembering the copy this
  // process just loaded lets an unchanged save skip a second SELECT. The map is capped so
  // a long-lived process cannot keep every old session id. A delete still reads the database
  // on the next request, because this map is not used for get.
  const loadedSessions = new Map<string, session.SessionData>();
  const loadedSessionMax = 2_000;

  function rememberLoaded(sid: string, sess: session.SessionData): void {
    if (loadedSessions.size >= loadedSessionMax && !loadedSessions.has(sid)) {
      const oldest = loadedSessions.keys().next().value;
      if (oldest !== undefined) {
        loadedSessions.delete(oldest);
      }
    }
    loadedSessions.set(sid, snapshotSession(sess));
  }

  function remember(sid: string): void {
    destroyed.set(sid, Date.now() + DESTROYED_SESSION_TTL_MS);
  }

  function wasDestroyed(sid: string): boolean {
    const until = destroyed.get(sid);
    if (until === undefined) {
      return false;
    }
    if (until <= Date.now()) {
      destroyed.delete(sid);
      return false;
    }
    return true;
  }

  const read = inner.get.bind(inner);
  const remove = inner.destroy.bind(inner);
  inner.get = (sid, callback) => {
    if (wasDestroyed(sid)) {
      callback(null, null);
      return;
    }
    if (cacheReads) {
      const cached = cachedSession(sid);
      if (cached !== undefined) {
        loaded.add(sid);
        rememberLoaded(sid, cached);
        callback(null, cached);
        return;
      }
    }
    read(sid, (error, sess) => {
      if (!error && sess) {
        loaded.add(sid);
        rememberLoaded(sid, sess);
        if (cacheReads) {
          rememberSessionRead(sid, sess);
        }
      }
      callback(error, sess);
    });
  };
  inner.set = (sid, sess, callback) => {
    if (wasDestroyed(sid)) {
      callback?.(null);
      return;
    }
    // WHY: rolling saves the cookie on every response. When the account and lastSeen match
    // the copy loaded for this id, the row does not need another read. A changed lastSeen
    // or authenticator flag still takes the locked write.
    if (!sessionWriteNeeded(loadedSessions.get(sid), sess)) {
      callback?.(null);
      return;
    }
    // WHY: another API process can delete the row while this request is still open.
    // Inserting it again would sign the previous person back in. A new login uses a new
    // id, so a missing row for an id this process already loaded is a deleted session.
    // The row is locked for the read and the write together. A separate read can see
    // mfaVerified false, and the authenticator save can land before this write, which
    // would put the unverified copy back.
    void writeGuardedSession(pool, sid, sess, loaded, wasDestroyed).then(
      (saved) => {
        if (saved) {
          rememberLoaded(sid, saved);
          if (cacheReads) {
            rememberSessionRead(sid, saved);
          }
        }
        callback?.(null);
      },
      (error: unknown) => {
        callback?.(error instanceof Error ? error : new Error('The session could not be saved.'));
      },
    );
  };
  inner.destroy = (sid, callback?: (error?: unknown) => void) => {
    remember(sid);
    loaded.delete(sid);
    loadedSessions.delete(sid);
    sessionReads.delete(sid);
    remove(sid, callback);
  };
  inner.touch = (sid, _sess, callback?: (error?: unknown) => void) => {
    // WHY: rolling calls touch on every response, and the Postgres store answers with
    // UPDATE expire. That write lands on every upload even when lastSeen did not change.
    // The browser cookie still rolls. The row expiry moves when lastSeen is saved, at most
    // every thirty seconds, which is far inside the fifteen-minute prune.
    if (wasDestroyed(sid)) {
      callback?.();
      return;
    }
    callback?.();
  };
  return Object.assign(inner, { wasDestroyed });
}

/**
 * WHY: the lock covers the read and the write. Without it, a file request can read the
 * session before the authenticator code is saved and then write that older copy back.
 */
async function writeGuardedSession(
  pool: Pool,
  sid: string,
  sess: session.SessionData,
  loaded: Set<string>,
  wasDestroyed: (sid: string) => boolean,
): Promise<session.SessionData | undefined> {
  // WHY: a rolling cookie used to open a transaction and lock the session row on every
  // upload. The unlocked read is enough when the account and lastSeen are unchanged.
  // A write still takes the lock, so an authenticator save cannot land between the read
  // and the update.
  if (wasDestroyed(sid)) {
    return undefined;
  }
  const preview = await pool.query<{ sess: session.SessionData }>(
    `SELECT sess FROM "session" WHERE sid = $1`,
    [sid],
  );
  const previewExisting = readStoredSession(preview.rows[0]?.sess);
  if (!previewExisting && loaded.has(sid)) {
    return undefined;
  }
  const previewNext = keepAcceptedAuthenticator(previewExisting, sess);
  if (previewExisting && sessionContentsUnchanged(previewExisting, previewNext)) {
    return previewExisting;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // WHY: the row is locked by id alone. The database clock can disagree with a frozen
    // test clock, and an expiry filter would then skip the write and leave the old session.
    const current = await client.query<{ sess: session.SessionData }>(
      `SELECT sess FROM "session" WHERE sid = $1 FOR UPDATE`,
      [sid],
    );
    if (wasDestroyed(sid)) {
      await client.query('ROLLBACK');
      return undefined;
    }
    const existing = readStoredSession(current.rows[0]?.sess);
    if (!existing && loaded.has(sid)) {
      await client.query('ROLLBACK');
      return undefined;
    }
    const next = keepAcceptedAuthenticator(existing, sess);
    // WHY: the unlocked read can race with another save. Checking again under the lock
    // skips a write that became a cookie-only change, and still stores lastSeen or the
    // authenticator flag when that is what changed.
    if (existing && sessionContentsUnchanged(existing, next)) {
      await client.query('ROLLBACK');
      return existing;
    }
    await client.query(
      `INSERT INTO "session" (sid, sess, expire)
       VALUES ($1, $2::json, to_timestamp($3))
       ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
      [sid, JSON.stringify(next), sessionExpireSeconds(next)],
    );
    await client.query('COMMIT');
    loaded.add(sid);
    return next;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * WHY: the cookie expiry is the lifetime the store already writes. A session with no
 * expiry uses one day, which is the store default when the cookie has no date.
 */
/**
 * WHY: the driver returns a json column as an object, and some clients return the same
 * column as text. Reading either shape keeps the authenticator flag visible to the merge.
 */
function readStoredSession(value: unknown): session.SessionData | undefined {
  if (typeof value === 'string') {
    return JSON.parse(value) as session.SessionData;
  }
  if (typeof value === 'object' && value !== null) {
    return value as session.SessionData;
  }
  return undefined;
}

function sessionExpireSeconds(sess: session.SessionData): number {
  const expires = sess.cookie.expires;
  if (expires) {
    return Math.ceil(new Date(expires).valueOf() / 1000);
  }
  return Math.ceil(Date.now() / 1000 + 24 * 60 * 60);
}

/**
 * WHY: a page load asks for many files at once, and each request saves the session it
 * loaded. A file request that started before the authenticator code still holds
 * mfaVerified false. Writing that copy after the code was accepted would refuse the
 * finance page and ask for the code again. The same session never un-verifies itself,
 * so a stored true stays true.
 */
function keepAcceptedAuthenticator(
  existing: session.SessionData | null | undefined,
  incoming: session.SessionData,
): session.SessionData {
  const saved = existing?.user;
  const next = incoming.user;
  if (!saved?.mfaVerified || !next || saved.id !== next.id || next.mfaVerified) {
    return incoming;
  }
  return {
    ...incoming,
    user: { ...next, mfaVerified: true },
  };
}

/**
 * WHY: a late response must not put the destroyed session cookie back on the phone. The
 * clear-cookie header from sign-out stays, because that header is what removes the old id.
 */
function dropRevivedSessionCookie(
  res: {
    headersSent: boolean;
    getHeader: (name: string) => unknown;
    setHeader: (name: string, value: string[]) => void;
    removeHeader: (name: string) => void;
  },
  cookieName: string,
  loadedId: string,
  currentId: string,
  wasDestroyed: (sid: string) => boolean,
): void {
  if (!wasDestroyed(loadedId) || currentId !== loadedId) {
    return;
  }
  // WHY: a streamed file sends its headers before the body finishes. Changing Set-Cookie
  // after that throws and stops the API. The store already refuses to revive the row.
  if (res.headersSent) {
    return;
  }
  const header = res.getHeader('Set-Cookie');
  if (header === undefined) {
    return;
  }
  const cookies = (Array.isArray(header) ? header : [String(header)]).filter((cookie) => {
    if (!cookie.startsWith(`${cookieName}=`)) {
      return true;
    }
    return /(?:^|;\s*)(?:Max-Age=0\b|Expires=Thu, 01 Jan 1970)/i.test(cookie);
  });
  if (cookies.length === 0) {
    res.removeHeader('Set-Cookie');
    return;
  }
  res.setHeader('Set-Cookie', cookies);
}

/**
 * WHY: resave is off because lastSeen is written by the lifetime check. Saving every request
 * would write a row even when nobody is signed in. saveUninitialized is off so a visit that
 * never signs in does not create a session row.
 */
export function sessionMiddleware(store: SessionStore, settings: SessionSettings): RequestHandler {
  const cookie = sessionCookie(settings);
  const attached = session({
    store,
    secret: settings.sessionSecret,
    resave: false,
    saveUninitialized: false,
    name: cookie.name,
    rolling: cookie.rolling,
    cookie: cookie.cookie,
  });
  return (req, res, next) => {
    attached(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      const loadedId = req.sessionID;
      const end = res.end.bind(res);
      res.end = ((...args: Parameters<typeof res.end>) => {
        dropRevivedSessionCookie(res, cookie.name, loadedId, req.sessionID, store.wasDestroyed);
        return end(...args);
      }) as typeof res.end;
      next();
    });
  };
}

/** lastSeen is written at most this often. The idle windows are minutes and hours. */
export const LAST_SEEN_REFRESH_MS = 30_000;

/**
 * WHY: every request used to write lastSeen, and each upload then locked the session row
 * before the photo work started. Thirty seconds is far inside the staff idle window of
 * thirty minutes, so a phone that is still sending slips stays signed in. A stolen cookie
 * can stay usable for at most that extra half minute after the idle limit.
 */
export function shouldRefreshLastSeen(lastSeen: number, now: number): boolean {
  return now - lastSeen >= LAST_SEEN_REFRESH_MS;
}

/**
 * WHY: the stored session and the copy express-session wants to save can differ only in
 * the cookie expiry. Comparing the account, createdAt, and lastSeen decides whether the
 * row itself changed. A mismatch on any of those has to be written, or a later request
 * would read the old idle time or the unverified authenticator flag.
 */
export function sessionContentsUnchanged(
  existing: session.SessionData,
  incoming: session.SessionData,
): boolean {
  return (
    existing.createdAt === incoming.createdAt &&
    existing.lastSeen === incoming.lastSeen &&
    existing.user?.id === incoming.user?.id &&
    existing.user?.role === incoming.user?.role &&
    existing.user?.mfaVerified === incoming.user?.mfaVerified
  );
}

/**
 * WHY: the rolling cookie asks the store to save on every response. A save is required when
 * this process has not loaded the row, or when lastSeen, the account, or the authenticator
 * flag changed. Skipping the other saves avoids a session SELECT on every finance poll.
 * A missing loaded copy still writes, so a new login is not left only in memory.
 */
export function sessionWriteNeeded(
  loaded: session.SessionData | undefined,
  incoming: session.SessionData,
): boolean {
  if (loaded === undefined) {
    return true;
  }
  return !sessionContentsUnchanged(loaded, incoming);
}

/**
 * WHY: express-session mutates the object it loaded. The remembered copy has to be separate,
 * or a later lastSeen change would look unchanged and the idle clock would not be saved.
 * Only the fields the write check compares are copied. A full JSON clone on every poll
 * would spend the CPU this skip is meant to save.
 */
export function snapshotSession(sess: session.SessionData): session.SessionData {
  return {
    cookie: { originalMaxAge: sess.cookie.originalMaxAge ?? null },
    createdAt: sess.createdAt,
    lastSeen: sess.lastSeen,
    user: sess.user
      ? { id: sess.user.id, role: sess.user.role, mfaVerified: sess.user.mfaVerified }
      : undefined,
  };
}

/**
 * WHY: finance and admin see every slip, so they share the short window. Only a driver gets
 * the long one. Any other role uses the short window.
 */
function limitsFor(
  role: UserRole,
  settings: SessionLifetimes,
): { idleMs: number; absoluteMs: number } {
  if (role === 'driver') {
    return { idleMs: settings.driverIdleMs, absoluteMs: settings.driverAbsoluteMs };
  }
  return { idleMs: settings.staffIdleMs, absoluteMs: settings.staffAbsoluteMs };
}

/**
 * WHY: the browser can keep a cookie after the idle window. createdAt and lastSeen live in
 * the server session, so editing the cookie cannot extend them. A driver may stay for twelve
 * idle hours and seven days. Finance and admin see every slip, so they get thirty idle
 * minutes and eight hours absolute.
 */
export function enforceSessionLifetime(
  settings: SessionLifetimes,
  now: () => number = Date.now,
): RequestHandler {
  return (req, res, next) => {
    const account = req.session.user;
    const createdAt = req.session.createdAt;
    const lastSeen = req.session.lastSeen;
    if (!account || createdAt === undefined || lastSeen === undefined) {
      next();
      return;
    }
    const limits = limitsFor(account.role, settings);
    const clock = now();
    if (clock - lastSeen > limits.idleMs || clock - createdAt > limits.absoluteMs) {
      req.session.destroy(() => {
        const requestId = res.locals.requestId;
        res
          .status(401)
          .json(
            errorBody(
              'SESSION_EXPIRED',
              'Sign in again.',
              typeof requestId === 'string' ? requestId : 'unknown',
            ),
          );
      });
      return;
    }
    if (shouldRefreshLastSeen(lastSeen, clock)) {
      req.session.lastSeen = clock;
    }
    next();
  };
}

function regenerateSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

/**
 * WHY: regenerate issues a new session id before the user id is stored. An id copied from
 * the browser before sign-in cannot be reused as the signed-in session. The row is saved
 * before this returns, because the login response carries the cookie and the next request
 * may land on the other API. That process reads the table, and a cookie sent before the
 * insert finishes is a 401 on a session that is about to exist.
 */
export async function establishLoginSession(
  req: Request,
  account: SessionAccount,
  now: number = Date.now(),
): Promise<void> {
  await regenerateSession(req);
  req.session.user = account;
  req.session.createdAt = now;
  req.session.lastSeen = now;
  await saveSession(req);
}

/**
 * WHY: the store and the lifetime check have to run as one middleware. The health routes
 * stay in front of it. Closing the store stops the fifteen-minute prune timer so a shutdown
 * is not kept alive by that interval.
 */
export function createSession(
  pool: Pool,
  settings: SessionSettings,
  options: SessionStoreOptions = {},
): { handle: RequestHandler; close: () => void } {
  const store = createSessionStore(pool, options);
  const attached = sessionMiddleware(store, settings);
  const lifetime = enforceSessionLifetime(settings);
  return {
    close: () => {
      store.close();
    },
    handle: (req, res, next) => {
      attached(req, res, (error?: unknown) => {
        if (error) {
          next(error);
          return;
        }
        lifetime(req, res, next);
      });
    },
  };
}

/**
 * WHY: disabling a user, changing their role, or resetting their password must end every
 * server session at once. Deleting the rows does that. A token stored only in the browser
 * could not be cancelled.
 */
export async function destroyAllSessionsForUser(
  db: { query: (text: string, params?: readonly unknown[]) => Promise<unknown> },
  userId: string,
): Promise<void> {
  await db.query(`DELETE FROM "session" WHERE sess->'user'->>'id' = $1`, [userId]);
  clearSessionReadCache();
}

/**
 * WHY: a password change proves who is at this browser, so this session stays. Every other
 * session was opened with the old password and has to sign in again. Deleting the current
 * row as well would sign out the person who just succeeded.
 */
export async function destroyOtherSessionsForUser(
  db: { query: (text: string, params?: readonly unknown[]) => Promise<unknown> },
  userId: string,
  keepSessionId: string,
): Promise<void> {
  await db.query(`DELETE FROM "session" WHERE sess->'user'->>'id' = $1 AND sid <> $2`, [
    userId,
    keepSessionId,
  ]);
  clearSessionReadCache();
}
