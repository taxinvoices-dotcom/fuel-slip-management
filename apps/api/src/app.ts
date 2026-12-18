import compression from 'compression';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import { stdSerializers, type Logger } from 'pino';
import { AppError, errorBody } from './lib/errors.ts';
import { redactRequestUrl } from './lib/request-log.ts';
import { resolveRequestId } from './lib/request-id.ts';
import { route } from './middleware/authz.ts';
import {
  apiRateLimit,
  authRateLimit,
  configuredOrigin,
  csrfOriginCheck,
  requireJsonBody,
  securityHeaders,
  uploadRateLimit,
  type SecurityOptions,
} from './middleware/hardening.ts';

const READY_TIMEOUT_MS = 1000;

export type Queryable = {
  query: (text: string) => Promise<unknown>;
};

export type AppDeps = {
  db: Queryable;
  logger: Logger;
  security: SecurityOptions;
  captureException?: (error: unknown) => void;
  session?: RequestHandler;
  mount?: (app: Express) => void;
};

type RequestWithId = express.Request & { id?: string };

/**
 * WHY: the pool will wait up to two seconds for a connection. Readiness must answer in one
 * second so a load balancer stops sending drivers to an API that cannot reach the database.
 * The query text is a constant, so there is no user input to bind.
 */
export async function databaseIsReady(db: Queryable): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.query('SELECT 1'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('database timeout')), READY_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const id = resolveRequestId(req.headers);
    (req as RequestWithId).id = id;
    res.locals.requestId = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}

function currentRequestId(res: express.Response): string {
  const id = res.locals.requestId;
  return typeof id === 'string' ? id : 'unknown';
}

function isJsonSyntaxError(error: unknown): error is SyntaxError {
  return error instanceof SyntaxError && 'body' in error;
}

function retryAfterSeconds(error: AppError): number | undefined {
  if (!('retryAfterSeconds' in error)) {
    return undefined;
  }
  const value = error.retryAfterSeconds;
  return typeof value === 'number' ? value : undefined;
}

function isTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    (error as { type?: string }).type === 'entity.too.large'
  );
}

/**
 * WHY: createApp builds the app without listening. Tests can call it with a fake database
 * and never open a port, so a failure in one test cannot block the next.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();

  // WHY: one hop of proxy is the load balancer. Trusting it makes the client IP and the
  // secure cookie flag use the forwarded connection instead of the balancer's own address.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // WHY: this is first so every later line, including a rejected body, carries the same id.
  app.use(requestIdMiddleware());

  const photoOrigin = configuredOrigin(deps.security.photoStorageOrigin);
  const appOrigin = configuredOrigin(deps.security.appOrigin);

  // WHY: headers are first so a rejected write still carries them. A later route cannot
  // forget the policy, because it is already on the response.
  app.use(securityHeaders(photoOrigin));

  // WHY: compression sits after the security headers and before the handler so the bytes on
  // the wire are smaller for a phone on 4G, while the headers are already attached.
  app.use(compression());

  // WHY: the logger sits before the JSON parser so an oversized or invalid body is still
  // logged. Authorization, the cookie, and any field named password are redacted so a
  // login attempt cannot land in the log file.
  app.use(
    pinoHttp({
      logger: deps.logger,
      genReqId: (req) => {
        const existing = (req as RequestWithId).id;
        return existing ?? resolveRequestId(req.headers);
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.body.password',
          'req.body.currentPassword',
          'req.body.newPassword',
          'req.body.email',
          'req.body.code',
          'req.body.backupCode',
          'req.body.backupCodes',
          'req.query.q',
          'password',
          '*.password',
          '*.currentPassword',
          '*.newPassword',
          '*.email',
        ],
        censor: '[redacted]',
      },
      serializers: {
        req(incoming) {
          const serialized = stdSerializers.req(incoming);
          if (typeof serialized.url === 'string') {
            serialized.url = redactRequestUrl(serialized.url);
          }
          return serialized;
        },
      },
    }),
  );

  // WHY: the address limits run before the body is read. A flood of writes is refused here,
  // and /healthz is outside /api so a load balancer is not counted.
  app.use('/api', apiRateLimit());
  app.use('/api/auth', authRateLimit());
  app.use(csrfOriginCheck(appOrigin));
  app.use(requireJsonBody());

  // WHY: 100kb is enough for a JSON login or a correction and far too small for a photo.
  // Photos arrive later as multipart with their own limit. A huge JSON body must not tie up the process.
  app.use(express.json({ limit: '100kb' }));

  route(app, 'get', '/healthz', 'public', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  route(app, 'get', '/readyz', 'public', (_req, res, next) => {
    databaseIsReady(deps.db)
      .then((ready) => {
        if (!ready) {
          res
            .status(503)
            .json(errorBody('NOT_READY', 'Database is unreachable', currentRequestId(res)));
          return;
        }
        res.status(200).json({ status: 'ok' });
      })
      .catch(next);
  });

  // WHY: health checks stay in front of the session store. A database that can answer SELECT 1
  // must not be marked down because the session table is busy.
  if (deps.session) {
    app.use(deps.session);
  }

  // WHY: the upload limit needs the session user, so it sits after the session middleware
  // and before the routes. POST /api/slips is counted even though that handler comes later.
  app.use(uploadRateLimit());

  deps.mount?.(app);

  app.use((_req, res) => {
    res.status(404).json(errorBody('NOT_FOUND', 'Not found', currentRequestId(res)));
  });

  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    const requestId = currentRequestId(res);

    if (isTooLarge(error)) {
      res.status(413).json(errorBody('PAYLOAD_TOO_LARGE', 'Request body is too large', requestId));
      return;
    }

    if (isJsonSyntaxError(error)) {
      res.status(400).json(errorBody('INVALID_JSON', 'Request body is not valid JSON', requestId));
      return;
    }

    if (error instanceof AppError) {
      // WHY: a full photo queue answers 503. Retry-After tells the phone to wait five
      // seconds. Without the header it would resend at once and the queue would stay full.
      const retryAfter = retryAfterSeconds(error);
      if (retryAfter !== undefined) {
        res.setHeader('Retry-After', String(retryAfter));
      }
      res.status(error.httpStatus).json(errorBody(error.code, error.message, requestId));
      return;
    }

    // WHY: the client receives a fixed sentence. The real error, which may contain SQL,
    // goes to the logger and to Sentry only.
    deps.logger.error({ requestId }, 'unhandled error');
    deps.captureException?.(error);
    res.status(500).json(errorBody('INTERNAL', 'Something went wrong', requestId));
  };

  app.use(handleError);
  return app;
}
