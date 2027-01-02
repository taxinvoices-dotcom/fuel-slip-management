import { Buffer } from 'node:buffer';
import cluster from 'node:cluster';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { config as loadDotenv } from 'dotenv';
import pino from 'pino';
import { createApp } from './app.ts';
import { apiWorkerCount } from './cluster-workers.ts';
import { loadEnvOrExit } from './config/env.ts';
import { configuredOrigin } from './middleware/hardening.ts';
import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS } from './http-timeouts.ts';
import { createPool, warmPool } from './db/pool.ts';
import { startEventLoopDelayMonitor } from './middleware/overload.ts';
import { mountRoutes } from './mount-routes.ts';
import { createSession } from './modules/auth/session.ts';
import { createPhotoStorage } from './modules/storage/s3.ts';
import { captureSentry, initSentry } from './sentry.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const envPath = resolve(repoRoot, '.env');
const webDist = resolve(repoRoot, 'apps/web/dist');

// WHY: one .env at the repository root feeds both Docker Compose and this process.
// Loading it from the file location, not the shell's current directory, keeps `npm run dev`
// working when the workspace starts inside apps/api. A test sets FSMS_SKIP_DOTENV and passes
// its own values, so this process must not open a private .env that CI does not have.
if (process.env.FSMS_SKIP_DOTENV !== '1') {
  loadDotenv({ path: envPath });
}

/**
 * WHY: one person stays under the built-in ceilings. The contract job sends many calls and
 * sets these names so a 429 does not hide a real 500. An unset or unusable value keeps the
 * ceiling. The numbers are not secrets.
 */
function rateLimitFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
    return undefined;
  }
  return value;
}

function rateLimitsFromEnv():
  { apiPerMinute?: number; authPerMinute?: number; uploadPerWindow?: number } | undefined {
  const apiPerMinute = rateLimitFromEnv('API_RATE_LIMIT_PER_MINUTE');
  const authPerMinute = rateLimitFromEnv('API_AUTH_RATE_LIMIT_PER_MINUTE');
  // WHY: a one-address upload run of 20 drivers for 5 minutes exceeds 60 slips per user.
  // The load overlay raises this ceiling. An unset value keeps the pump-queue limit of 60.
  const uploadPerWindow = rateLimitFromEnv('API_UPLOAD_LIMIT_PER_WINDOW');
  if (apiPerMinute === undefined && authPerMinute === undefined && uploadPerWindow === undefined) {
    return undefined;
  }
  return { apiPerMinute, authPerMinute, uploadPerWindow };
}

const config = loadEnvOrExit();
const logger = pino({ level: config.logLevel });

function start(): void {
  void initSentry(config.sentryDsn);

  const pool = createPool(config.databaseUrl, config.dbPoolMax, {
    statementTimeoutMs: config.dbStatementTimeoutMs,
    connectionTimeoutMs: config.dbConnectionTimeoutMs,
  });
  const eventLoop = startEventLoopDelayMonitor();
  const sessions = createSession(
    pool,
    {
      sessionSecret: config.sessionSecret,
      cookieName: config.session.cookieName,
      secureCookie: config.session.secureCookie,
      driverIdleMs: config.session.driverIdleMs,
      driverAbsoluteMs: config.session.driverAbsoluteMs,
      staffIdleMs: config.session.staffIdleMs,
      staffAbsoluteMs: config.session.staffAbsoluteMs,
    },
    // WHY: tests mark the authenticator flag with SQL. The one-second read cache would
    // keep the unverified copy and refuse the finance request that follows.
    { cacheReads: config.nodeEnv !== 'test' },
  );

  // WHY: Postgres reports a dropped idle connection as an error event. With no listener,
  // Node exits. The process has to stay up so /readyz can answer 503 while the database is down.
  pool.on('error', (error: Error & { code?: string }) => {
    logger.error({ pgCode: error.code }, 'idle database connection closed');
  });

  const app = createApp({
    db: pool,
    logger,
    security: {
      appOrigin: configuredOrigin(config.appOrigin),
      photoStorageOrigin: configuredOrigin(config.s3.publicEndpoint),
    },
    captureException: (error) => {
      captureSentry(error);
    },
    session: sessions.handle,
    mount: (expressApp) => {
      mountRoutes(expressApp, {
        db: pool,
        totpKey: Buffer.from(config.totpEncryptionKey, 'base64'),
        storage: createPhotoStorage(config.s3),
        weekStartsOn: config.weekStartsOn,
        // WHY: the load API runs as development, and 100 finance readers ask for the same
        // slip page. Tests leave the cache off so a row inserted by SQL is visible at once.
        cacheReads: config.nodeEnv !== 'test',
      });
    },
    eventLoopDelayMs: eventLoop.meanMs,
    // WHY: production serves the built web app from this process so the browser has one origin.
    // Development uses Vite, and a missing dist must not turn an API 404 into HTML.
    webRoot:
      (config.nodeEnv === 'production' || process.env.SERVE_WEB === '1') && existsSync(webDist)
        ? webDist
        : undefined,
    nodeEnv: config.nodeEnv,
    metricsToken: config.metricsToken,
    rateLimits: rateLimitsFromEnv(),
  });

  void listenAfterWarm();

  async function listenAfterWarm(): Promise<void> {
    try {
      await warmPool(pool, config.dbPoolMax);
    } catch {
      // WHY: listen still has to happen when Postgres is down, otherwise /readyz cannot
      // answer 503. The first request opens a connection again.
      logger.warn('database pool warm failed');
    }

    const server = app.listen(config.port, () => {
      logger.info({ port: config.port }, 'listening');
    });
    // WHY: they must be longer than the load balancer's 60 second idle timeout, otherwise
    // users see random 502 errors. headersTimeout stays above keepAliveTimeout.
    server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    server.headersTimeout = HEADERS_TIMEOUT_MS;

    let shuttingDown = false;
    const shutdown = (signal: string): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      shutdownServer({
        signal,
        server,
        pool,
        logger,
        exit: (code) => process.exit(code),
        beforeEnd: () => {
          sessions.close();
          eventLoop.stop();
        },
      });
    };

    // WHY: a Linux deploy stops the process with SIGTERM, and that handler closes the pool.
    // Windows does not deliver SIGTERM from another program, so Ctrl+C arrives as SIGINT.
    // Both signals run the same shutdown. The dev script starts this file directly because
    // a file watcher would stop the child by force and the shutdown log would never appear.
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }
}

export type ClosableServer = {
  close: (callback: (error?: Error) => void) => void;
};

export type EndablePool = {
  end: () => Promise<void>;
};

/**
 * WHY: stop accepting new connections, wait until the ones already inside finish, then close
 * the pool. A second signal must not run this twice, which the caller guards. The ten second
 * timer is the point at which a stuck request stops blocking a deploy.
 */
export function shutdownServer(options: {
  signal: string;
  server: ClosableServer;
  pool: EndablePool;
  logger: Pick<Logger, 'info' | 'error' | 'flush'>;
  exit: (code: number) => void;
  beforeEnd?: () => void;
}): void {
  const { signal, server, pool, logger, exit, beforeEnd } = options;

  const finish = (code: number): void => {
    // WHY: pino writes asynchronously. Exiting immediately would drop the shutdown line,
    // and a deploy log would look like the process had crashed.
    logger.flush(() => {
      exit(code);
    });
  };

  logger.info({ signal }, 'shutting down');

  const forced = setTimeout(() => {
    logger.error('shutdown timed out');
    finish(1);
  }, 10_000);

  server.close((closeError) => {
    beforeEnd?.();
    pool
      .end()
      .then(() => {
        clearTimeout(forced);
        logger.info('shutdown complete');
        finish(closeError ? 1 : 0);
      })
      .catch(() => {
        clearTimeout(forced);
        finish(1);
      });
  });
}

const entry = process.argv[1];
const startedDirectly =
  entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;

if (startedDirectly) {
  const workers = apiWorkerCount(process.env.API_WORKERS);
  // WHY: the primary only forks. Listening in the primary as well would put three
  // processes on one port and open a third database pool the budget did not count.
  if (cluster.isPrimary && workers > 1) {
    let stopping = false;
    for (let index = 0; index < workers; index += 1) {
      cluster.fork();
    }
    const stop = (): void => {
      stopping = true;
      for (const worker of Object.values(cluster.workers ?? {})) {
        worker?.kill('SIGTERM');
      }
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    cluster.on('exit', (worker, code, signal) => {
      if (stopping || signal === 'SIGTERM' || signal === 'SIGINT') {
        return;
      }
      logger.warn({ pid: worker.process.pid, code }, 'api worker exited');
      cluster.fork();
    });
  } else {
    start();
  }
}
