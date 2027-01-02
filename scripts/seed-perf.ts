import { config as loadDotenv } from 'dotenv';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { hashPassword } from '../apps/api/src/modules/auth/password.ts';
import { withSeedTransaction } from './seed-db.ts';
import {
  assertSeedAllowed,
  SeedArgumentError,
  SeedConfigError,
  SeedExistsError,
  seedFailureText,
} from './seed-guard.ts';
import { DEV_PASSWORD } from './seed-plan.ts';

export const PERF_DRIVER_COUNT = 200;
export const PERF_VEHICLE_COUNT = 150;
export const DEFAULT_PERF_SLIP_COUNT = 500_000;

/**
 * WHY: half a million slips cannot be inserted from JavaScript one row at a time.
 * generate_series builds them in the database. Amounts are integer cents cast to
 * numeric, so the float from random() only picks a cent and is not what gets stored.
 * Eighty-five percent of days are weekdays and the clock prefers 06:00-17:59 SAST.
 * A future hour this week is moved back seven days, which keeps the weekday.
 * Dates run back about four years from the current Johannesburg week.
 */
export const PERF_SLIP_SQL = `
INSERT INTO fuel_slips (
  driver_id, vehicle_id, fuel_type, amount, litres, slip_at, uploaded_at,
  photo_key, photo_checksum, photo_bytes, idempotency_key
)
SELECT
  drivers.id,
  vehicles.id,
  (CASE WHEN series.n % 2 = 0 THEN 'diesel' ELSE 'petrol' END)::fuel_type,
  (series.cents::numeric / 100),
  round(series.cents::numeric / CASE WHEN series.n % 2 = 0 THEN 2215 ELSE 2349 END, 2),
  series.slip_at,
  series.slip_at,
  'perf/slips/' || series.n::text,
  (md5('perf-a-' || series.n::text) || md5('perf-b-' || series.n::text))::char(64),
  48000,
  gen_random_uuid()
FROM (
  SELECT
    drawn.n,
    drawn.cents,
    (
      CASE
        WHEN drawn.local_ts > (now() AT TIME ZONE 'Africa/Johannesburg')
          THEN drawn.local_ts - interval '7 days'
        ELSE drawn.local_ts
      END
    ) AT TIME ZONE 'Africa/Johannesburg' AS slip_at
  FROM (
    SELECT
      gs.n,
      (15000 + floor(random() * 135001))::bigint AS cents,
      (
        (
          date_trunc('week', now() AT TIME ZONE 'Africa/Johannesburg')::date
          - (floor(random() * 211)::int * 7)
          + CASE
              WHEN random() < 0.85 THEN floor(random() * 5)::int
              ELSE 5 + floor(random() * 2)::int
            END
        ) + make_interval(
          hours => CASE
            WHEN random() < 0.80 THEN 6 + floor(random() * 12)::int
            ELSE floor(random() * 24)::int
          END,
          mins => floor(random() * 60)::int
        )
      ) AS local_ts
    FROM generate_series(1, $1::int) AS gs(n)
  ) AS drawn
) AS series
JOIN (
  SELECT id, (row_number() OVER (ORDER BY email) - 1)::int AS slot
  FROM users
  WHERE email LIKE 'perf-driver-%@example.com'
) AS drivers ON drivers.slot = ((series.n - 1) % ${PERF_DRIVER_COUNT})
JOIN (
  SELECT id, (row_number() OVER (ORDER BY registration) - 1)::int AS slot
  FROM vehicles
  WHERE registration LIKE 'PF%'
) AS vehicles ON vehicles.slot = ((series.n - 1) % ${PERF_VEHICLE_COUNT})
`;

/**
 * WHY: the row count is chosen at the command line so a test can insert a few thousand
 * rows and a speed check can insert the full 500,000. The default stays on the parser.
 * seedPerf itself has no default, so a forgotten argument cannot load half a million slips.
 */
export function parseSlipCount(argument: string | undefined): number {
  if (argument === undefined) {
    return DEFAULT_PERF_SLIP_COUNT;
  }
  if (!/^[1-9][0-9]*$/.test(argument)) {
    throw new SeedArgumentError(
      'Slip count must be a positive whole number. Usage: npm run db:seed:perf -- 500000',
    );
  }
  const count = Number(argument);
  if (!Number.isSafeInteger(count)) {
    throw new SeedArgumentError('Slip count is too large.');
  }
  return count;
}

/**
 * WHY: npm and tsx leave the script path in the argument list on some launches.
 * The count is the single remaining word. Two numbers are a mistake, and the
 * default of 500,000 applies only when the developer passed none.
 */
export function slipCountFromArgv(argv: readonly string[]): number {
  const positional = argv.filter((argument) => {
    if (argument.startsWith('-')) {
      return false;
    }
    return basename(argument) !== 'seed-perf.ts';
  });
  if (positional.length > 1) {
    throw new SeedArgumentError(
      'Slip count must be a positive whole number. Usage: npm run db:seed:perf -- 500000',
    );
  }
  return parseSlipCount(positional[0]);
}

function assertSlipCount(slipCount: number): void {
  if (!Number.isSafeInteger(slipCount) || slipCount < 1) {
    throw new SeedArgumentError(
      'Slip count must be a positive whole number. Usage: npm run db:seed:perf -- 500000',
    );
  }
}

/**
 * WHY: the command reports how many slips landed and that VACUUM ran. It does not
 * print the performance-driver emails. Those accounts are not for signing in.
 */
export function formatPerfSeedOutput(slipCount: number): string {
  const drivers = PERF_DRIVER_COUNT.toString();
  const vehicles = PERF_VEHICLE_COUNT.toString();
  return `Performance seed loaded ${slipCount.toString()} slips across ${drivers} drivers and ${vehicles} vehicles.\nVACUUM finished.\n`;
}

/**
 * WHY: tests import this file. The loader must not connect just because a test
 * read the SQL text.
 */
function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: the first performance driver is the lock for this set. A second run would
 * add another half million slips, or fail on the email and quote the hash.
 */
async function alreadySeeded(client: PoolClient): Promise<boolean> {
  const existing = await client.query(
    `SELECT 1 FROM users WHERE email = 'perf-driver-0001@example.com' LIMIT 1`,
  );
  return (existing.rowCount ?? 0) > 0;
}

/**
 * WHY: the 200 drivers and 150 vehicles are the population the slips are spread across.
 * One Argon2 hash is stored on every performance driver. Repeating the hash 200 times
 * would make this speed test slower than the queries it exists to measure, and nobody
 * signs in as these accounts. The slip insert is one INSERT ... SELECT so the count
 * stays in the database. VACUUM (ANALYZE) runs after commit so the planner sees the rows
 * that were kept and the visibility map lets totals stay on the covering index. ANALYZE
 * alone leaves every totals scan fetching the heap. A second run stops so the table does
 * not silently double.
 */
export async function seedPerf(pool: Pool, slipCount: number): Promise<{ slipCount: number }> {
  assertSeedAllowed(process.env.NODE_ENV);
  assertSlipCount(slipCount);
  const passwordHash = await hashPassword(DEV_PASSWORD);
  await withSeedTransaction(pool, async (client) => {
    if (await alreadySeeded(client)) {
      throw new SeedExistsError(
        'Performance seed is already loaded. Leave the existing rows in place.',
      );
    }
    await client.query(
      `INSERT INTO users (name, email, role, password_hash, must_change_password)
       SELECT
         'Perf Driver ' || lpad(gs.n::text, 4, '0'),
         'perf-driver-' || lpad(gs.n::text, 4, '0') || '@example.com',
         'driver'::user_role,
         $1,
         false
       FROM generate_series(1, ${PERF_DRIVER_COUNT}::int) AS gs(n)`,
      [passwordHash],
    );
    await client.query(
      `INSERT INTO vehicles (registration, description)
       SELECT
         'PF ' || lpad(gs.n::text, 5, '0'),
         'Performance vehicle ' || gs.n::text
       FROM generate_series(1, ${PERF_VEHICLE_COUNT}::int) AS gs(n)`,
    );
    await client.query(PERF_SLIP_SQL, [slipCount]);
    const inserted = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM fuel_slips WHERE photo_key LIKE 'perf/slips/%'`,
    );
    if (inserted.rows[0]?.count !== slipCount.toString()) {
      throw new Error('Performance slip insert wrote the wrong number of rows.');
    }
  });
  const client = await pool.connect();
  try {
    await client.query('VACUUM (ANALYZE)');
  } finally {
    client.release();
  }
  return { slipCount };
}

/**
 * WHY: this is the npm command. Production is refused before .env is read. The
 * count is the only argument, and a database failure is reduced to its code so
 * the user insert, which contains the password hash, is not printed.
 */
async function main(): Promise<void> {
  try {
    assertSeedAllowed(process.env.NODE_ENV);
    loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env') });
    assertSeedAllowed(process.env.NODE_ENV);
    const slipCount = slipCountFromArgv(process.argv.slice(2));
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new SeedConfigError();
    }
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      const seeded = await seedPerf(pool, slipCount);
      process.stdout.write(formatPerfSeedOutput(seeded.slipCount));
    } finally {
      await pool.end();
    }
  } catch (error) {
    console.error(seedFailureText(error));
    process.exit(1);
  }
}

if (isDirectRun('seed-perf.ts')) {
  await main();
}
