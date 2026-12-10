import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Logger } from 'pino';
import { config as loadDotenv } from 'dotenv';
import { Pool } from 'pg';
import pino from 'pino';
import { createApp } from './app.ts';
import { loadEnvOrExit } from './config/env.ts';

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');

// WHY: one .env at the repository root feeds both Docker Compose and this process.
// Loading it from the file location, not the shell's current directory, keeps `npm run dev`
// working when the workspace starts inside apps/api. A test sets FSMS_SKIP_DOTENV and passes
// its own values, so this process must not open a private .env that CI does not have.
if (process.env.FSMS_SKIP_DOTENV !== '1') {
  loadDotenv({ path: envPath });
}

const config = loadEnvOrExit();
const logger = pino({ level: config.nodeEnv === 'production' ? 'info' : 'debug' });

/**
 * WHY: each setting stops a different outage.
 * max 20 keeps one small API from opening enough connections to fill the database.
 * idleTimeoutMillis 30000 returns unused connections so an idle night does not hold them.
 * connectionTimeoutMillis 2000 fails a request when the database does not answer, instead of queueing drivers behind a hung connect.
 * statement_timeout 5000 cancels a runaway query on the server so one slip total cannot occupy a connection forever.
 */
export function createPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
  });
}

async function captureException(error: unknown): Promise<void> {
  if (!config.sentryDsn) {
    return;
  }
  const sentry = await import('@sentry/node');
  sentry.captureException(error);
}

function start(): void {
  if (config.sentryDsn) {
    void import('@sentry/node').then((sentry) => {
      sentry.init({
        dsn: config.sentryDsn,
        sendDefaultPii: false,
        beforeSend(event) {
          if (event.request) {
            delete event.request.data;
            delete event.request.cookies;
          }
          return event;
        },
      });
    });
  }

  const pool = createPool(config.databaseUrl);

  // WHY: Postgres reports a dropped idle connection as an error event. With no listener,
  // Node exits. The process has to stay up so /readyz can answer 503 while the database is down.
  pool.on('error', (error: Error & { code?: string }) => {
    logger.error({ pgCode: error.code }, 'idle database connection closed');
  });

  const app = createApp({
    db: pool,
    logger,
    captureException: (error) => {
      void captureException(error);
    },
  });

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port }, 'listening');
  });

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    shutdownServer({ signal, server, pool, logger, exit: (code) => process.exit(code) });
  };

  // WHY: a Linux deploy stops the process with SIGTERM, and that handler closes the pool.
  // Windows does not deliver SIGTERM from another program, so Ctrl+C arrives as SIGINT.
  // Both signals run the same shutdown. The dev script starts this file directly because
  // a file watcher would stop the child by force and the shutdown log would never appear.
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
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
}): void {
  const { signal, server, pool, logger, exit } = options;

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
  start();
}
