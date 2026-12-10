import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { verify } from 'argon2';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.ts';
import { seedDev } from '../../../scripts/seed-dev.ts';
import { SeedExistsError } from '../../../scripts/seed-guard.ts';
import { DEV_PASSWORD } from '../../../scripts/seed-plan.ts';
import { seedPerf } from '../../../scripts/seed-perf.ts';

const PERF_ROWS = 2_000;

describe('seed data', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  const previousNodeEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    container = await new PostgreSqlContainer('postgres:16').start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    await runMigrations(container.getConnectionUri(), 'up');
  }, 180_000);

  afterAll(async () => {
    process.env.NODE_ENV = previousNodeEnv;
    await pool.end();
    await container.stop();
  });

  it('loads the development set once and keeps the rows on a second run', async () => {
    const now = new Date();
    const seeded = await seedDev(pool, now);
    expect(seeded.password).toBe(DEV_PASSWORD);
    expect(seeded.logins).toHaveLength(15);

    const roles = await pool.query<{ role: string; n: number }>(
      `SELECT role::text AS role, count(*)::int AS n
       FROM users
       WHERE email LIKE '%@dev.example'
       GROUP BY role`,
    );
    const byRole = new Map(roles.rows.map((row) => [row.role, row.n]));
    expect(byRole.get('admin')).toBe(1);
    expect(byRole.get('finance')).toBe(2);
    expect(byRole.get('driver')).toBe(12);

    const plate = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM vehicles WHERE registration = 'CA123-456'`,
    );
    expect(plate.rows[0]?.n).toBe(1);
    const spaced = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM vehicles WHERE registration ~ '[[:space:]]'`,
    );
    expect(spaced.rows[0]?.n).toBe(0);

    const slips = await pool.query<{
      n: number;
      petrol: number;
      diesel: number;
      verified: number;
      queried: number;
      dates_ok: boolean;
      amounts_ok: boolean;
      photos_ok: boolean;
    }>(
      `SELECT
         count(*)::int AS n,
         count(*) FILTER (WHERE fuel_type = 'petrol')::int AS petrol,
         count(*) FILTER (WHERE fuel_type = 'diesel')::int AS diesel,
         count(*) FILTER (WHERE status = 'verified')::int AS verified,
         count(*) FILTER (WHERE status = 'queried')::int AS queried,
         bool_and(
           slip_at <= $1::timestamptz
           AND slip_at >= $1::timestamptz - interval '91 days'
           AND business_date = (slip_at AT TIME ZONE 'Africa/Johannesburg')::date
         ) AS dates_ok,
         bool_and(amount >= 150::numeric AND amount <= 1500::numeric) AS amounts_ok,
         bool_and(
           photo_key LIKE 'dev/slips/%'
           AND length(photo_checksum) = 64
           AND photo_bytes > 0
         ) AS photos_ok
       FROM fuel_slips
       WHERE photo_key LIKE 'dev/%'`,
      [now],
    );
    const slip = slips.rows[0];
    expect(slip?.n).toBe(300);
    expect(slip?.petrol).toBe(150);
    expect(slip?.diesel).toBe(150);
    expect(slip?.verified).toBe(12);
    expect(slip?.queried).toBe(8);
    expect(slip?.dates_ok).toBe(true);
    expect(slip?.amounts_ok).toBe(true);
    expect(slip?.photos_ok).toBe(true);

    const credits = await pool.query<{ type: string; n: number }>(
      `SELECT type::text AS type, count(*)::int AS n FROM engen_credit GROUP BY type`,
    );
    const byCredit = new Map(credits.rows.map((row) => [row.type, row.n]));
    expect(byCredit.get('balance')).toBe(1);
    expect(byCredit.get('top_up')).toBe(2);

    const hash = await pool.query<{ password_hash: string; kinds: number }>(
      `SELECT
         min(password_hash) AS password_hash,
         count(DISTINCT password_hash)::int AS kinds
       FROM users
       WHERE email LIKE '%@dev.example'`,
    );
    const stored = hash.rows[0]?.password_hash;
    expect(hash.rows[0]?.kinds).toBe(1);
    expect(stored?.startsWith('$argon2id$')).toBe(true);
    if (!stored) {
      throw new Error('Dev password hash is missing.');
    }
    expect(await verify(stored, DEV_PASSWORD)).toBe(true);

    await expect(seedDev(pool, now)).rejects.toBeInstanceOf(SeedExistsError);
    const after = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM fuel_slips WHERE photo_key LIKE 'dev/%'`,
    );
    expect(after.rows[0]?.n).toBe(300);
  });

  it('loads the performance set with generate_series and analyzes it', async () => {
    await seedPerf(pool, PERF_ROWS);

    const population = await pool.query<{ drivers: number; vehicles: number }>(
      `SELECT
         (SELECT count(*)::int FROM users WHERE email LIKE 'perf-driver-%@example.com') AS drivers,
         (SELECT count(*)::int FROM vehicles WHERE registration LIKE 'PF%') AS vehicles`,
    );
    expect(population.rows[0]?.drivers).toBe(200);
    expect(population.rows[0]?.vehicles).toBe(150);

    const shape = await pool.query<{
      total: number;
      weekdays: number;
      daytime: number;
      drivers: number;
      vehicles: number;
      amounts_ok: boolean;
      in_window: boolean;
      has_old: boolean;
      has_recent: boolean;
    }>(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (
           WHERE EXTRACT(ISODOW FROM slip_at AT TIME ZONE 'Africa/Johannesburg') BETWEEN 1 AND 5
         )::int AS weekdays,
         count(*) FILTER (
           WHERE EXTRACT(HOUR FROM slip_at AT TIME ZONE 'Africa/Johannesburg') BETWEEN 6 AND 17
         )::int AS daytime,
         count(DISTINCT driver_id)::int AS drivers,
         count(DISTINCT vehicle_id)::int AS vehicles,
         bool_and(amount >= 150::numeric AND amount <= 1500::numeric) AS amounts_ok,
         bool_and(
           slip_at <= now()
           AND slip_at >= now() - interval '4 years 40 days'
         ) AS in_window,
         bool_or(slip_at < now() - interval '3 years') AS has_old,
         bool_or(slip_at > now() - interval '60 days') AS has_recent
       FROM fuel_slips
       WHERE photo_key LIKE 'perf/slips/%'`,
    );
    const row = shape.rows[0];
    expect(row?.total).toBe(PERF_ROWS);
    expect(row?.drivers).toBe(200);
    expect(row?.vehicles).toBe(150);
    expect(row?.amounts_ok).toBe(true);
    expect(row?.in_window).toBe(true);
    expect(row?.has_old).toBe(true);
    expect(row?.has_recent).toBe(true);
    expect((row?.weekdays ?? 0) * 100 > PERF_ROWS * 78).toBe(true);
    expect((row?.daytime ?? 0) * 100 > PERF_ROWS * 75).toBe(true);

    const analyzed = await pool.query<{ analyzed: boolean }>(
      `SELECT reltuples >= $1 AS analyzed
       FROM pg_class
       WHERE oid = 'public.fuel_slips'::regclass`,
      [PERF_ROWS],
    );
    expect(analyzed.rows[0]?.analyzed).toBe(true);

    await expect(seedPerf(pool, PERF_ROWS)).rejects.toBeInstanceOf(SeedExistsError);
  });
});
