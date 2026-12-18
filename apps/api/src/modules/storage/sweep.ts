import type { Pool } from 'pg';
import type { PhotoStorage } from './s3.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * WHY: a failed upload can leave a photo in the bucket with no slip row. Those objects are
 * deleted after 24 hours so a retry that is still in flight is not removed. A key that belongs
 * to a slip, including a voided slip, stays. The slip row is the record; the file is its evidence.
 */
export async function deleteOrphanPhotos(
  pool: Pool,
  storage: PhotoStorage,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = now.getTime() - DAY_MS;
  const old = (await storage.listPhotos()).filter((item) => item.lastModified.getTime() <= cutoff);
  if (old.length === 0) {
    return 0;
  }
  const keys = old.map((item) => item.key);
  const existing = await pool.query<{ photo_key: string }>(
    `SELECT photo_key FROM fuel_slips WHERE photo_key = ANY($1::text[])`,
    [keys],
  );
  const known = new Set(existing.rows.map((row) => row.photo_key));
  let deleted = 0;
  for (const item of old) {
    if (known.has(item.key)) {
      continue;
    }
    await storage.deletePhoto(item.key);
    deleted += 1;
  }
  return deleted;
}

/**
 * WHY: slips older than RETENTION_YEARS are personal data. This count is written to the log so
 * the Information Officer can see the backlog. The rows are not deleted. Destruction waits for
 * that decision, and a nightly job must not become the decision by itself.
 */
export async function countSlipsPastRetention(pool: Pool, retentionYears: number): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM fuel_slips
     WHERE business_date < ((now() AT TIME ZONE 'Africa/Johannesburg')::date - make_interval(years => $1::int))`,
    [retentionYears],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/**
 * WHY: 02:00 in Johannesburg is 00:00 UTC, and South Africa does not use daylight saving.
 * The worker waits until that hour instead of sweeping on every mail poll. A sweep on startup
 * would delete an upload that is still being retried.
 */
export function msUntilRetentionSweep(now: number): number {
  const date = new Date(now);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0);
  const target = next >= now ? next : next + DAY_MS;
  return target - now;
}
