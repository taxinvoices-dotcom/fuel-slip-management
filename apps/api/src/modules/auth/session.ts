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

type SessionStore = session.Store & { close: () => void };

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
export function createSessionStore(pool: Pool): SessionStore {
  const PgStore = connectPgSimple(session);
  return new PgStore({
    pool,
    tableName: 'session',
    createTableIfMissing: false,
    pruneSessionInterval: PRUNE_INTERVAL_SECONDS,
  });
}

/**
 * WHY: resave is off because lastSeen is written by the lifetime check. Saving every request
 * would write a row even when nobody is signed in. saveUninitialized is off so a visit that
 * never signs in does not create a session row.
 */
export function sessionMiddleware(store: session.Store, settings: SessionSettings): RequestHandler {
  const cookie = sessionCookie(settings);
  return session({
    store,
    secret: settings.sessionSecret,
    resave: false,
    saveUninitialized: false,
    name: cookie.name,
    rolling: cookie.rolling,
    cookie: cookie.cookie,
  });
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
    req.session.lastSeen = clock;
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
): { handle: RequestHandler; close: () => void } {
  const store = createSessionStore(pool);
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
}
