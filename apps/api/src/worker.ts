import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import pino from 'pino';
import { loadEnvOrExit } from './config/env.ts';
import { createPool } from './db/pool.ts';
import { processOutboxOnce, readOutboxMetrics } from './modules/mail/deliver.ts';
import { createEmailProvider } from './modules/mail/provider.ts';
import {
  countSlipsPastRetention,
  deleteOrphanPhotos,
  msUntilRetentionSweep,
} from './modules/storage/sweep.ts';
import { createPhotoStorage } from './modules/storage/s3.ts';
import { captureSentry, initSentry } from './sentry.ts';

const envPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');
const HEALTH_INTERVAL_MS = 60_000;
const POLL_INTERVAL_MS = 2_000;

if (process.env.FSMS_SKIP_DOTENV !== '1') {
  loadDotenv({ path: envPath });
}

/**
 * WHY: a stopped worker must be visible without opening the database. The file is the
 * heartbeat a monitor can stat, and the log line is the same fact for a log search.
 * The numbers are the pending count and the age of the oldest pending row.
 */
export async function writeWorkerHealth(
  file: string,
  pending: number,
  oldest: number | null,
): Promise<void> {
  const line = JSON.stringify({
    at: new Date().toISOString(),
    pending,
    oldestPendingAgeSeconds: oldest,
  });
  await writeFile(file, `${line}\n`, 'utf8');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

/**
 * WHY: this process sends mail and, once a night, clears orphan photos. It is not the API,
 * so a slow provider cannot use the CPU that is answering drivers. The loop stays up when one batch throws.
 */
export async function runMailWorker(options: {
  once?: boolean;
  healthFile?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const config = loadEnvOrExit();
  const logger = pino({ level: config.nodeEnv === 'production' ? 'info' : 'debug' });
  const pool = createPool(config.databaseUrl, config.dbPoolMax, {
    statementTimeoutMs: config.dbStatementTimeoutMs,
    connectionTimeoutMs: config.dbConnectionTimeoutMs,
  });
  const provider = createEmailProvider(config.email);
  const storage = createPhotoStorage(config.s3);
  let nextSweepAt = Date.now() + msUntilRetentionSweep(Date.now());
  const healthFile =
    options.healthFile ?? process.env.WORKER_HEALTH_FILE ?? resolve(tmpdir(), 'fsms-worker-health');
  await initSentry(config.sentryDsn);
  const captureException = config.sentryDsn ? captureSentry : undefined;

  pool.on('error', (error: Error & { code?: string }) => {
    logger.error({ pgCode: error.code }, 'idle database connection closed');
  });

  let lastHealth = 0;
  const stop = options.signal;

  const tick = async (): Promise<void> => {
    try {
      const claimed = await processOutboxOnce(pool, {
        appOrigin: config.appOrigin,
        provider,
        captureException,
      });
      if (claimed > 0) {
        logger.info({ claimed }, 'outbox batch');
      }
    } catch (error) {
      const pgCode =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      logger.error({ pgCode }, 'outbox batch failed');
    }
    if (Date.now() >= nextSweepAt) {
      try {
        const deleted = await deleteOrphanPhotos(pool, storage);
        const pastRetention = await countSlipsPastRetention(pool, config.retentionYears);
        logger.info(
          { orphanPhotosDeleted: deleted, slipsPastRetention: pastRetention },
          'slips past retention are flagged only; the Information Officer has not approved deletion',
        );
      } catch (error) {
        const pgCode =
          typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
        logger.error({ pgCode }, 'nightly slip care failed');
      }
      nextSweepAt = Date.now() + msUntilRetentionSweep(Date.now() + 1000);
    }
    if (Date.now() - lastHealth >= HEALTH_INTERVAL_MS) {
      try {
        const metrics = await readOutboxMetrics(pool);
        await writeWorkerHealth(healthFile, metrics.pending, metrics.oldestPendingAgeSeconds);
        logger.info(metrics, 'worker health');
        lastHealth = Date.now();
      } catch {
        logger.error('worker health failed');
      }
    }
  };

  await tick();
  if (options.once) {
    await pool.end();
    return;
  }

  while (!stop?.aborted) {
    await sleep(POLL_INTERVAL_MS);
    if (stop?.aborted) {
      break;
    }
    await tick();
  }
  await pool.end();
}

const entry = process.argv[1];
const startedDirectly =
  entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;

if (startedDirectly) {
  const signal = new AbortController();
  process.on('SIGTERM', () => {
    signal.abort();
  });
  process.on('SIGINT', () => {
    signal.abort();
  });
  void runMailWorker({ signal: signal.signal }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'worker failed';
    console.error(message.includes('@') ? 'worker failed' : message);
    process.exit(1);
  });
}
