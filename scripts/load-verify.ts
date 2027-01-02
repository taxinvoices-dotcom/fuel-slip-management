import { config as loadDotenv } from 'dotenv';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { loadTargetRefusal } from './load-plan.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const startedFile = resolve(root, 'tests/load/results/started-at.txt');
const keysFile = resolve(root, 'tests/load/results/upload-keys.log');

/**
 * WHY: a test may import this module later. The database check must run only when the
 * file is the process entry.
 */
function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: the count is only meaningful for slips uploaded during this run. An old start
 * time would include yesterday's uploads and hide a failed insert.
 */
function readStartedAt(): string {
  const fromEnv = process.env.LOAD_STARTED_AT;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return readFileSync(startedFile, 'utf8').trim();
}

/**
 * WHY: the k6 script records every key it sent. The count is printed beside the SQL
 * result so a missing log is visible. The duplicate query remains the pass or fail.
 */
function recordedKeyCount(): number | undefined {
  try {
    const text = readFileSync(keysFile, 'utf8');
    return text.split(/\r?\n/).filter((line) => line.includes('idempotency_key=')).length;
  } catch {
    return undefined;
  }
}

/**
 * WHY: k6 can report a 201 while a retry still stored a second row. The duplicate query
 * is the check that fails the run. The printed slip count is the evidence the human
 * copies next to the k6 summary. The database URL is never printed.
 */
async function main(): Promise<void> {
  loadDotenv({ path: resolve(root, '.env') });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing. Copy .env.example to .env.');
  }
  const refusal = loadTargetRefusal({
    nodeEnv: process.env.NODE_ENV,
    baseUrl: process.env.LOAD_BASE_URL ?? 'http://localhost:3000',
    databaseUrl,
  });
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  const started = readStartedAt();
  if (Number.isNaN(Date.parse(started))) {
    throw new Error('LOAD_STARTED_AT must be an ISO timestamp from the start of the run.');
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const created = await pool.query<{ slips_created: string }>(
      `SELECT count(*)::text AS slips_created
       FROM fuel_slips
       WHERE uploaded_at >= $1::timestamptz
         AND photo_key NOT LIKE 'perf/slips/%'`,
      [started],
    );
    const duplicates = await pool.query<{ duplicate_idempotency_groups: string }>(
      `SELECT count(*)::text AS duplicate_idempotency_groups
       FROM (
         SELECT idempotency_key
         FROM fuel_slips
         WHERE uploaded_at >= $1::timestamptz
         GROUP BY idempotency_key
         HAVING count(*) > 1
       ) AS duplicates`,
      [started],
    );
    const slipsCreated = created.rows[0]?.slips_created ?? '0';
    const duplicateGroups = duplicates.rows[0]?.duplicate_idempotency_groups ?? '0';
    const keys = recordedKeyCount();
    process.stdout.write(`slips_created=${slipsCreated}\n`);
    process.stdout.write(`duplicate_idempotency_groups=${duplicateGroups}\n`);
    if (keys !== undefined) {
      process.stdout.write(`recorded_idempotency_keys=${keys.toString()}\n`);
    }
    if (duplicateGroups !== '0') {
      throw new Error('Duplicate idempotency keys were stored.');
    }
  } finally {
    await pool.end();
  }
}

if (isDirectRun('load-verify.ts')) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Load verify failed.';
    console.error(message);
    process.exit(1);
  });
}
