import { Pool } from 'pg';
import { parseMoney } from '@fsms/shared';
import { businessDateOf, centsToDecimal, periodBounds } from './harness.ts';

const BOUNDARIES = [
  '2024-02-28T22:00:00.000Z',
  '2024-02-29T21:59:59.000Z',
  '2026-01-31T22:00:00.000Z',
  '2026-12-06T21:59:59.000Z',
  '2026-12-06T22:00:00.000Z',
];

/**
 * WHY: Node reads TZ when the process starts. This child is started once for each zone,
 * so a date that follows the host clock would disagree with the other children.
 */
async function main(): Promise<void> {
  const databaseUrl = process.env.CORRECTNESS_DATABASE_URL;
  if (databaseUrl === undefined) {
    throw new Error('CORRECTNESS_DATABASE_URL is required.');
  }
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const dates = [];
    for (const slipAt of BOUNDARIES) {
      const stored = await pool.query<{ day: string }>(
        `SELECT ($1::timestamptz AT TIME ZONE 'Africa/Johannesburg')::date::text AS day`,
        [slipAt],
      );
      dates.push({
        slipAt,
        luxon: businessDateOf(slipAt),
        sql: stored.rows[0]?.day ?? '',
        week: periodBounds('week', businessDateOf(slipAt)),
        month: periodBounds('month', businessDateOf(slipAt)),
      });
    }
    const cents = parseMoney('12.50') + parseMoney('0.05');
    process.stdout.write(
      `${JSON.stringify({
        tz: process.env.TZ ?? '',
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        dates,
        money: centsToDecimal(cents),
      })}\n`,
    );
  } finally {
    await pool.end();
  }
}

await main();
