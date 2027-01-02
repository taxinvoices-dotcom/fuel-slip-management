import type { Request, RequestHandler, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { errorBody } from '../lib/errors.ts';

export const API_REQUESTS_PER_MINUTE = 300;
export const API_WINDOW_MS = 60 * 1000;
export const AUTH_REQUESTS_PER_MINUTE = 60;
export const AUTH_WINDOW_MS = 60 * 1000;
export const UPLOAD_REQUESTS_PER_WINDOW = 60;
export const UPLOAD_WINDOW_MS = 10 * 60 * 1000;
export const UPLOAD_PATH = '/api/slips';
export const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * WHY: the driver page needs the camera and must not be granted a microphone or a location.
 * Naming only camera would leave those two at the browser default. Other features stay at
 * that default so this header does not have to list every new browser capability.
 */
export const PERMISSIONS_POLICY = 'camera=(self), microphone=(), geolocation=()';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const JSON_METHODS = new Set(['POST', 'PUT', 'PATCH']);

export type SecurityOptions = {
  appOrigin: string;
  photoStorageOrigin: string;
};

/**
 * WHY: APP_ORIGIN and the photo endpoint are full URLs. The Origin header and a
 * content-security-policy source are scheme, host, and port only. Comparing the raw
 * string would fail on a trailing slash, and a path is not a legal image source.
 */
export function configuredOrigin(value: string): string {
  return new URL(value).origin;
}

/**
 * WHY: a browser write from another site must not change a signed-in driver.
 * Origin is compared in full because the browser sends scheme, host, and port and no path.
 * Referer is used only when Origin is absent, and only its origin is compared, because the
 * header also carries the page path. Requiring the whole Referer to equal APP_ORIGIN would
 * refuse every real page. A missing pair is refused so a form with both headers stripped
 * cannot write.
 */
export function originAllowed(
  appOrigin: string,
  originHeader: string | undefined,
  refererHeader: string | undefined,
): boolean {
  if (originHeader !== undefined && originHeader.length > 0) {
    return originHeader === appOrigin;
  }
  if (refererHeader === undefined || refererHeader.length === 0) {
    return false;
  }
  try {
    return new URL(refererHeader).origin === appOrigin;
  } catch {
    return false;
  }
}

/**
 * WHY: a write that is not JSON can be a cross-site form or a file the handler did not expect.
 * GET, HEAD, and DELETE have no body in this API, so they are left alone. Requiring JSON on
 * those would refuse the health check. The slip upload is the one write that is not JSON,
 * and only multipart is added there. A charset parameter is ignored so application/json
 * from a normal browser still passes.
 */
export function contentTypeAllowed(
  method: string,
  path: string,
  header: string | undefined,
): boolean {
  if (!JSON_METHODS.has(method)) {
    return true;
  }
  const media = header?.split(';')[0]?.trim().toLowerCase();
  if (media === 'application/json') {
    return true;
  }
  return method === 'POST' && path === UPLOAD_PATH && media === 'multipart/form-data';
}

/**
 * WHY: the upload ceiling is per person, not per office address. Keying only by IP would
 * stop every driver on one connection after 60 slips. An unsigned request has no user id,
 * so it gets its own address key and cannot spend a real user's allowance.
 */
export function uploadRateKey(userId: string | undefined, ip: string): string {
  if (userId !== undefined && userId.length > 0) {
    return `user:${userId}`;
  }
  return `anonymous:${ip}`;
}

function requestId(res: Response): string {
  const id = res.locals.requestId;
  return typeof id === 'string' ? id : 'unknown';
}

function limited(windowMs: number, limit: number, message: string, key?: (req: Request) => string) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false, keyGeneratorIpFallback: false },
    ...(key === undefined
      ? {}
      : {
          keyGenerator: (req) => key(req),
        }),
    handler: (_req, res) => {
      res.status(429).json(errorBody('RATE_LIMITED', message, requestId(res)));
    },
  });
}

/**
 * WHY: the browser app and the API share one origin. These headers tell the browser to load
 * scripts, styles, and connections only from that origin, and images also from the private
 * photo host. Helmet does not set Permissions-Policy, so the camera line is added here.
 * Leaving that header off would let a page request the microphone and location. HSTS is one
 * year with subdomains so a later HTTP visit is upgraded. A wrong photo host breaks slip
 * images until the header is corrected.
 */
export function securityHeaders(photoStorageOrigin: string): RequestHandler {
  const headers = helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'blob:', 'data:', photoStorageOrigin],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    strictTransportSecurity: {
      maxAge: HSTS_MAX_AGE_SECONDS,
      includeSubDomains: true,
    },
    referrerPolicy: { policy: 'no-referrer' },
    xContentTypeOptions: true,
  });
  return (req, res, next) => {
    headers(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
      next();
    });
  };
}

/**
 * WHY: the status is 403 and the body does not repeat the caller's origin. Naming the
 * expected origin would confirm it to a page that is probing. The check runs before the
 * body is read, so a cross-site write is refused without parsing it.
 */
export function csrfOriginCheck(appOrigin: string): RequestHandler {
  const expected = configuredOrigin(appOrigin);
  return (req, res, next) => {
    if (!WRITE_METHODS.has(req.method)) {
      next();
      return;
    }
    if (originAllowed(expected, req.get('origin'), req.get('referer'))) {
      next();
      return;
    }
    res.status(403).json(errorBody('ORIGIN_REJECTED', 'This request was refused.', requestId(res)));
  };
}

/**
 * WHY: the status is 415 so a client can tell a bad type from a bad JSON body, which is 400.
 * The check runs before the JSON parser. A text body must not be read into memory first.
 */
export function requireJsonBody(): RequestHandler {
  return (req, res, next) => {
    if (contentTypeAllowed(req.method, req.path, req.get('content-type'))) {
      next();
      return;
    }
    const message =
      req.path === UPLOAD_PATH
        ? 'Content-Type must be application/json or multipart/form-data.'
        : 'Content-Type must be application/json.';
    res.status(415).json(errorBody('UNSUPPORTED_MEDIA', message, requestId(res)));
  };
}

/**
 * WHY: 300 requests a minute from one address is enough for a driver refreshing slips and
 * too few for a script walking the API. The limit sits on /api only, so a load balancer
 * polling /healthz is not counted. Login and the authenticator challenge keep their own
 * tighter gates. This one is the ceiling for everything else.
 */
export function apiRateLimit(limit = API_REQUESTS_PER_MINUTE): RequestHandler {
  return limited(API_WINDOW_MS, limit, 'Too many requests. Try again later.');
}

/**
 * WHY: password and authenticator routes already have their own limits. Logout, the
 * current-user read, and password change do not. Sixty a minute from one address is five
 * times below the general ceiling, so those routes cannot be hammered at the /api rate.
 * A person signing in stays under it. One address must not be able to spend the whole
 * general budget on /api/auth.
 */
export function authRateLimit(limit = AUTH_REQUESTS_PER_MINUTE): RequestHandler {
  return limited(AUTH_WINDOW_MS, limit, 'Too many attempts. Try again later.');
}

/**
 * WHY: each signed-in user may upload 60 slips in 10 minutes. That matches a pump queue
 * and stops one account filling the disk. The limit is mounted on POST /api/slips so the
 * handler cannot forget it. Requests without a user are counted by address so they cannot
 * share one anonymous bucket. A load run may pass a higher ceiling so 20 drivers for five
 * minutes measure the server rather than this gate.
 */
export function uploadRateLimit(limit = UPLOAD_REQUESTS_PER_WINDOW): RequestHandler {
  const limiter = limited(UPLOAD_WINDOW_MS, limit, 'Too many uploads. Try again later.', (req) =>
    uploadRateKey(req.session?.user?.id, ipKeyGenerator(req.ip ?? '')),
  );
  return (req, res, next) => {
    if (req.method === 'POST' && req.path === UPLOAD_PATH) {
      limiter(req, res, next);
      return;
    }
    next();
  };
}
