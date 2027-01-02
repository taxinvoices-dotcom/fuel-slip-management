import { performance } from 'node:perf_hooks';
import compression from 'compression';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import { pinoHttp } from 'pino-http';
import { type Logger } from 'pino';
import { containsNullByte } from '@fsms/shared';
import { AppError, errorBody } from './lib/errors.ts';
import { queryKeysAllowed } from './lib/input.ts';
import { openApiDocument } from './openapi.ts';
import { accessLogsEnabled, serializeRequestLog, serializeResponseLog } from './lib/request-log.ts';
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
import {
  metricsAllowed,
  metricsRegistry,
  observeHttp,
  renderMetrics,
  routePattern,
} from './metrics.ts';
import { poolCheckoutTimedOut } from './db/pool-timeout.ts';
import { UPLOAD_RETRY_AFTER_SECONDS, uploadOverloadGuard } from './middleware/overload.ts';
import { tagSentryRequest } from './sentry.ts';
import { mountWeb } from './web-static.ts';

const READY_TIMEOUT_MS = 1000;

export type Queryable = {
  query: (text: string) => Promise<unknown>;
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
};

export type AppDeps = {
  db: Queryable;
  logger: Logger;
  security: SecurityOptions;
  captureException?: (error: unknown) => void;
  session?: RequestHandler;
  mount?: (app: Express) => void;
  eventLoopDelayMs?: () => number;
  webRoot?: string;
  nodeEnv?: 'development' | 'test' | 'production';
  metricsToken?: string;
  rateLimits?: { apiPerMinute?: number; authPerMinute?: number; uploadPerWindow?: number };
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
    tagSentryRequest(id);
    next();
  };
}

/**
 * WHY: Server-Timing is set when the handler calls end, which is the total time before
 * the bytes leave. Production omits it so a public response does not advertise how long
 * the database took. The histogram still records that duration for the scrape.
 */
function observeRequest(nodeEnv: 'development' | 'test' | 'production'): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    if (nodeEnv !== 'production') {
      const end = res.end.bind(res);
      res.end = ((...args: Parameters<express.Response['end']>) => {
        if (!res.headersSent) {
          res.setHeader('Server-Timing', `total;dur=${(performance.now() - started).toFixed(1)}`);
        }
        return end(...args);
      }) as express.Response['end'];
    }
    res.on('finish', () => {
      observeHttp({
        method: req.method,
        route: routePattern(req),
        status: res.statusCode,
        seconds: (performance.now() - started) / 1000,
      });
    });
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
  const nodeEnv = deps.nodeEnv ?? 'test';

  // WHY: one hop of proxy is the load balancer. Trusting it makes the client IP and the
  // secure cookie flag use the forwarded connection instead of the balancer's own address.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // WHY: API responses are Cache-Control no-store, so a browser must not reuse them. Express
  // still hashes every JSON body to build an ETag. That hash is wasted CPU on a slip list
  // that 100 finance readers request together, and a cached validator would be unused.
  app.disable('etag');

  // WHY: this is first so every later line, including a rejected body, carries the same id.
  app.use(requestIdMiddleware());

  const photoOrigin = configuredOrigin(deps.security.photoStorageOrigin);
  const appOrigin = configuredOrigin(deps.security.appOrigin);

  // WHY: headers are first so a rejected write still carries them. A later route cannot
  // forget the policy, because it is already on the response.
  app.use(securityHeaders(photoOrigin));

  // WHY: compression sits after the security headers and before the handler so the bytes on
  // the wire are smaller for a phone on 4G, while the headers are already attached.
  // A precompressed asset already sets Content-Encoding. Running gzip over those bytes
  // would corrupt the file. JSON responses do not set that header, so they are still compressed.
  // Level 1 keeps that saving and spends less CPU than the default level. 100 finance readers
  // otherwise wait on gzip while the phone still receives a smaller body.
  app.use(
    compression({
      level: 1,
      filter(req, res) {
        if (res.getHeader('Content-Encoding')) {
          return false;
        }
        return compression.filter(req, res);
      },
    }),
  );

  // WHY: this wrap sits after compression so it is the end the handler calls. The duration
  // header is written before compression flushes the body. Production omits the header.
  app.use(observeRequest(nodeEnv));

  // WHY: the logger sits before the JSON parser so an oversized or invalid body is still
  // logged. The serializer keeps the method, the path, and the status. Headers stay out,
  // so a session cookie or a password field cannot land in the log file.
  // wrapSerializers stays off because the default wrapper copies every header, including
  // the session cookie, before our serializer can drop it.
  if (accessLogsEnabled(deps.logger)) {
    app.use(
      pinoHttp({
        logger: deps.logger,
        wrapSerializers: false,
        genReqId: (req) => {
          const existing = (req as RequestWithId).id;
          return existing ?? resolveRequestId(req.headers);
        },
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'res.headers["set-cookie"]',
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
            return serializeRequestLog(incoming);
          },
          res(outgoing) {
            return serializeResponseLog(outgoing);
          },
        },
      }),
    );
  }

  // WHY: the address limits run before the body is read. A flood of writes is refused here,
  // and /healthz is outside /api so a load balancer is not counted.
  // API responses are no-store so a shared cache or the service worker cannot keep a slip,
  // a total, or a signed-in profile. Photo URLs are signed links to storage and are not
  // part of this response.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', apiRateLimit(deps.rateLimits?.apiPerMinute));
  app.use('/api/auth', authRateLimit(deps.rateLimits?.authPerMinute));
  app.use(csrfOriginCheck(appOrigin));
  app.use(requireJsonBody());

  // WHY: 100kb is enough for a JSON login or a correction and far too small for a photo.
  // Photos arrive later as multipart with their own limit. A huge JSON body must not tie up the process.
  app.use(express.json({ limit: '100kb' }));

  // WHY: Postgres rejects a null byte in text and the driver reports that as an unhandled
  // error. Stopping it here returns the same 400 every route would, including ones that
  // do not have their own string schema yet.
  app.use((req, res, next) => {
    if (containsNullByte(req.body) || containsNullByte(req.query) || containsNullByte(req.params)) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'The request is not valid.', currentRequestId(res)));
      return;
    }
    next();
  });

  route(app, 'get', '/metrics', 'public', (req, res, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'The query is not valid.', currentRequestId(res)));
      return;
    }
    // WHY: /metrics is not a public page. A private address may scrape it, and anyone
    // else must present the bearer token from config. A wrong or missing token gets the
    // same 401 as a signed-out call so the response does not reveal which check failed.
    if (
      !metricsAllowed({
        socketAddress: req.socket.remoteAddress,
        clientAddress: req.ip,
        authorization: req.get('authorization'),
        token: deps.metricsToken,
      })
    ) {
      res.status(401).json(errorBody('UNAUTHENTICATED', 'Sign in again.', currentRequestId(res)));
      return;
    }
    renderMetrics(deps.db)
      .then((body) => {
        res.setHeader('Content-Type', metricsRegistry.contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(body);
      })
      .catch(next);
  });

  route(app, 'get', '/healthz', 'public', (req, res) => {
    if (!queryKeysAllowed(req.query, [])) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'The query is not valid.', currentRequestId(res)));
      return;
    }
    res.status(200).json({ status: 'ok' });
  });

  route(app, 'get', '/readyz', 'public', (req, res, next) => {
    if (!queryKeysAllowed(req.query, [])) {
      res
        .status(400)
        .json(errorBody('VALIDATION', 'The query is not valid.', currentRequestId(res)));
      return;
    }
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

  // WHY: the document is public and does not need a session or the database. Serving it
  // before the session store means a busy session table cannot hide the contract, and the
  // staff authenticator check never sees the request. Production does not publish it.
  if (nodeEnv !== 'production') {
    route(app, 'get', '/api/openapi.json', 'public', (req, res) => {
      if (!queryKeysAllowed(req.query, [])) {
        res
          .status(400)
          .json(errorBody('VALIDATION', 'The query is not valid.', currentRequestId(res)));
        return;
      }
      res.status(200).json(openApiDocument());
    });
  }

  // WHY: health checks stay in front of the session store. A database that can answer SELECT 1
  // must not be marked down because the session table is busy.
  if (deps.session) {
    app.use(deps.session);
  }

  // WHY: the upload limit needs the session user, so it sits after the session middleware
  // and before the routes. POST /api/slips is counted even though that handler comes later.
  app.use(uploadRateLimit(deps.rateLimits?.uploadPerWindow));

  // WHY: the overload check sits with the upload limit. It refuses only POST /api/slips
  // when the last second of event-loop delay is over 200 ms, so finance reads still run.
  if (deps.eventLoopDelayMs) {
    app.use(uploadOverloadGuard(deps.eventLoopDelayMs));
  }

  deps.mount?.(app);

  // WHY: the built web app is mounted after the API so /api keeps its handlers. A missing
  // page then falls back to index.html. Development leaves webRoot unset and keeps the JSON 404.
  if (deps.webRoot) {
    mountWeb(app, deps.webRoot);
  }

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

    if (poolCheckoutTimedOut(error)) {
      // WHY: every connection is held by a request that is still inside its statement
      // budget. The database is up. 503 and Retry-After let the phone send the same
      // idempotency key again. A 500 would look like the slip was lost.
      deps.logger.warn({ requestId, errorClass: 'pool_timeout' }, 'database pool busy');
      res.setHeader('Retry-After', String(UPLOAD_RETRY_AFTER_SECONDS));
      res
        .status(503)
        .json(
          errorBody(
            'OVERLOADED',
            'The server is busy. Send the slip again in a few seconds.',
            requestId,
          ),
        );
      return;
    }

    // WHY: the client receives a fixed sentence. The name and the driver code go to the
    // logger. The message can contain SQL, so it stays out of the log line.
    const errorName = error instanceof Error ? error.name : 'Error';
    const errorCode =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    deps.logger.error({ requestId, errorName, errorCode }, 'unhandled error');
    deps.captureException?.(error);
    res.status(500).json(errorBody('INTERNAL', 'Something went wrong. Try again.', requestId));
  };

  app.use(handleError);
  return app;
}
