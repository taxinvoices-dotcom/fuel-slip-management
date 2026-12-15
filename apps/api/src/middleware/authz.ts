import type { UserRole } from '@fsms/shared';
import type { RequestHandler, Router } from 'express';
import type { Pool } from 'pg';
import { errorBody } from '../lib/errors.ts';
import { findUserById } from '../modules/auth/account.ts';

const ACTIVE_USER_CACHE_MS = 60_000;
const POLICY = Symbol('fsms.policy');
const MOUNT = Symbol('fsms.mount');

export type RoutePolicy = 'public' | 'authenticated' | { readonly roles: readonly UserRole[] };

export type ActiveAccount = {
  id: string;
  role: UserRole;
  isActive: boolean;
};

export type ListedRoute = {
  method: string;
  path: string;
  policy: RoutePolicy | undefined;
};

type CacheRow = {
  account: ActiveAccount | null;
  expiresAt: number;
};

type ExpressRoute = {
  path: string;
  methods: Record<string, boolean | undefined>;
  [POLICY]?: RoutePolicy;
};

type ExpressLayer = {
  route?: ExpressRoute;
  handle?: { stack?: ExpressLayer[] };
  [MOUNT]?: string;
};

const activeUsers = new Map<string, CacheRow>();
let nowMs = (): number => Date.now();

/**
 * WHY: a disabled account must lose access without a query on every request and without
 * waiting for the session's idle timeout. Sixty seconds is the trade-off: the row is read
 * at most once a minute, so a person who was just disabled can still complete a request
 * during that minute. After it ends, the next request is refused even if the session row
 * is still in the database.
 */
export async function loadActiveAccount(
  userId: string,
  now: number,
  load: (userId: string) => Promise<ActiveAccount | null>,
): Promise<ActiveAccount | null> {
  const hit = activeUsers.get(userId);
  if (hit && hit.expiresAt > now) {
    return hit.account;
  }
  const account = await load(userId);
  activeUsers.set(userId, { account, expiresAt: now + ACTIVE_USER_CACHE_MS });
  return account;
}

export function setActiveUserClock(now: () => number): void {
  nowMs = now;
}

export function resetActiveUserCache(): void {
  activeUsers.clear();
  nowMs = () => Date.now();
}

function requestId(res: { locals: { requestId?: unknown } }): string {
  return typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
}

function sendStatus(
  res: Parameters<RequestHandler>[1],
  status: 401 | 403,
  code: string,
  message: string,
): void {
  res.status(status).json(errorBody(code, message, requestId(res)));
}

/**
 * WHY: the idle and absolute limits already ran in the session middleware, because those
 * limits differ by role and live in config. This check rejects a session with no user or
 * no timestamps, which is what is left after that middleware destroys an expired session.
 * The database row is still read, through the one-minute cache, so a disabled account does
 * not keep access for the rest of the idle window.
 */
export function requireAuth(db: Pool): RequestHandler {
  return (req, res, next) => {
    const account = req.session.user;
    if (!account || req.session.createdAt === undefined || req.session.lastSeen === undefined) {
      sendStatus(res, 401, 'UNAUTHENTICATED', 'Sign in again.');
      return;
    }
    loadActiveAccount(account.id, nowMs(), async (userId) => {
      const user = await findUserById(db, userId);
      if (!user) {
        return null;
      }
      return { id: user.id, role: user.role, isActive: user.isActive };
    })
      .then((active) => {
        if (!active?.isActive) {
          sendStatus(res, 401, 'UNAUTHENTICATED', 'Sign in again.');
          return;
        }
        res.locals.authUser = active;
        next();
      })
      .catch(next);
  };
}

/**
 * WHY: the message does not name the role. "Admin only" would tell a driver which paths
 * belong to staff. The same sentence is returned for every missing role.
 */
export function requireRole(...roles: readonly UserRole[]): RequestHandler {
  const allowed = new Set(roles);
  return (req, res, next) => {
    const current = res.locals.authUser as ActiveAccount | undefined;
    const role = current?.role ?? req.session.user?.role;
    if (!role || !allowed.has(role)) {
      sendStatus(res, 403, 'FORBIDDEN', 'You cannot do that.');
      return;
    }
    next();
  };
}

type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

function stackOf(router: Router): ExpressLayer[] {
  const value = router as unknown as {
    stack?: ExpressLayer[];
    _router?: { stack: ExpressLayer[] };
  };
  if (value.stack) {
    return value.stack;
  }
  if (value._router) {
    return value._router.stack;
  }
  return [];
}

function guardsFor(policy: RoutePolicy, db: Pool): RequestHandler[] {
  if (policy === 'public') {
    return [];
  }
  if (policy === 'authenticated') {
    return [requireAuth(db)];
  }
  return [requireAuth(db), requireRole(...policy.roles)];
}

/**
 * WHY: a route that is added with router.get has no policy, and the stack walk fails the
 * build. Declaring the policy here is what makes a forgotten check visible. The guards run
 * before the handler, so the handler cannot be reached by the wrong role. A public route
 * does not take a database; every other policy does, because the active-user check reads it.
 */
export function route(
  router: Router,
  method: HttpMethod,
  path: string,
  policy: RoutePolicy,
  dbOrHandler: Pool | RequestHandler,
  ...handlers: RequestHandler[]
): void {
  if (typeof policy === 'object' && policy.roles.length === 0) {
    throw new Error('route policy needs at least one role');
  }
  const db = typeof dbOrHandler === 'function' ? undefined : dbOrHandler;
  const allHandlers = typeof dbOrHandler === 'function' ? [dbOrHandler, ...handlers] : handlers;
  if (policy !== 'public' && !db) {
    throw new Error('route policy needs a database');
  }
  const guards = policy === 'public' || !db ? [] : guardsFor(policy, db);
  router[method](path, ...guards, ...allHandlers);
  const layer = stackOf(router).at(-1);
  if (layer?.route) {
    layer.route[POLICY] = policy;
  }
}

/**
 * WHY: the child router's paths are relative. The mount prefix is stored on the layer so
 * the stack walk can rebuild /api/auth/login instead of reporting /login.
 */
export function mountRouter(parent: Router, prefix: string, child: Router): void {
  parent.use(prefix, child);
  const layer = stackOf(parent).at(-1);
  if (layer) {
    layer[MOUNT] = prefix;
  }
}

function joinPath(prefix: string, path: string): string {
  if (prefix.length === 0 || prefix === '/') {
    return path;
  }
  const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  if (path === '/') {
    return base;
  }
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

function walk(router: Router, prefix: string, out: ListedRoute[]): void {
  for (const layer of stackOf(router)) {
    if (layer.route) {
      const path = joinPath(prefix, layer.route.path);
      for (const [method, enabled] of Object.entries(layer.route.methods)) {
        if (!enabled) {
          continue;
        }
        out.push({ method: method.toUpperCase(), path, policy: layer.route[POLICY] });
      }
      continue;
    }
    if (layer.handle?.stack) {
      walk(layer.handle as Router, joinPath(prefix, layer[MOUNT] ?? ''), out);
    }
  }
}

export function listRoutes(app: Router): ListedRoute[] {
  const out: ListedRoute[] = [];
  walk(app, '', out);
  return out;
}
