import type { Pool, PoolClient } from 'pg';

const MONEY = 'FM999999999990.00';

export type CreditType = 'top_up' | 'balance';

export type CreditEntry = {
  id: string;
  type: CreditType;
  amount: string;
  effectiveFrom: string;
  note: string | null;
  createdAt: string;
  voidedAt: string | null;
};

export type CreditSummary = {
  baselineType: 'balance' | 'top_up' | 'none';
  baselineDate: string | null;
  baselineAmount: string;
  topUpsSinceBaseline: string;
  topUpCount: number;
  slipsSinceBaseline: string;
  slipCount: number;
  remaining: string;
  overdrawn: boolean;
};

type EntryRow = {
  id: string;
  type: CreditType;
  amount: string;
  effective_from: string;
  note: string | null;
  created_at: Date;
  voided_at: Date | null;
};

type SummaryRow = {
  baseline_type: CreditSummary['baselineType'];
  baseline_date: string | null;
  baseline_amount: string;
  top_ups: string;
  top_up_count: number;
  slips: string;
  slip_count: number;
  remaining: string;
  overdrawn: boolean;
};

function mapEntry(row: EntryRow): CreditEntry {
  return {
    id: row.id,
    type: row.type,
    amount: row.amount,
    effectiveFrom: row.effective_from,
    note: row.note,
    createdAt: row.created_at.toISOString(),
    voidedAt: row.voided_at === null ? null : row.voided_at.toISOString(),
  };
}

const entrySelect = `
  SELECT id,
         type,
         trim(to_char(amount, '${MONEY}')) AS amount,
         effective_from::text,
         note,
         created_at,
         voided_at
  FROM engen_credit
`;

/**
 * WHY: the list is the ledger finance reads, newest date first, with voided rows still present.
 * Ordering by the effective date matches the baseline rule, so the snapshot in force is at the top.
 * A deleted row would hide a void, so the query never filters voided_at away.
 */
export async function listCredit(pool: Pool): Promise<CreditEntry[]> {
  const result = await pool.query<EntryRow>(
    `${entrySelect}
     ORDER BY effective_from DESC, created_at DESC, id DESC`,
  );
  return result.rows.map(mapEntry);
}

/**
 * WHY: one statement keeps the baseline, the top-ups, and the slips on the same snapshot of the tables.
 * Adding the three parts in JavaScript could mix a float into a money figure, and three statements
 * could count a slip that was voided between them. A top-up on the same date as a balance snapshot
 * is already included in that snapshot and is not added again. Slips on that date are spend, so they
 * are subtracted. With no balance, the baseline amount is zero and the date is the earliest top-up,
 * and that top-up is counted because it was never inside a snapshot. The explain script runs this
 * same text, so a plan check cannot pass on a different statement.
 */
export const creditSummarySql = `-- A top-up on the same date as a balance snapshot is already included in that snapshot and is not added again.
     -- Slips on that date are spend and are subtracted. engen_credit_effective_idx orders the latest balance.
     -- A baseline date the planner cannot see used to scan every slip. The lateral lookup runs
     -- only when that date exists. OFFSET 0 keeps it under the lookup, and fuel_slips_totals_idx
     -- serves business_date on or after the baseline. amount is NOT NULL, so the count matches a count of ids.
     WITH latest_balance AS (
       SELECT amount, effective_from
       FROM engen_credit
       WHERE type = 'balance'
         AND voided_at IS NULL
       ORDER BY effective_from DESC, created_at DESC
       LIMIT 1
     ),
     earliest_top_up AS (
       SELECT min(effective_from) AS effective_from
       FROM engen_credit
       WHERE type = 'top_up'
         AND voided_at IS NULL
     ),
     baseline AS (
       SELECT
         CASE
           WHEN latest_balance.effective_from IS NOT NULL THEN 'balance'
           WHEN earliest_top_up.effective_from IS NOT NULL THEN 'top_up'
           ELSE 'none'
         END AS baseline_type,
         CASE
           WHEN latest_balance.effective_from IS NOT NULL THEN latest_balance.effective_from
           ELSE earliest_top_up.effective_from
         END AS baseline_date,
         COALESCE(latest_balance.amount, 0) AS baseline_amount
       FROM (SELECT 1) AS one_row
       LEFT JOIN latest_balance ON true
       LEFT JOIN earliest_top_up ON true
     ),
     top_ups AS (
       SELECT
         COALESCE(sum(entry.amount), 0) AS amount,
         count(entry.id)::int AS counted
       FROM baseline
       LEFT JOIN engen_credit AS entry
         ON entry.type = 'top_up'
        AND entry.voided_at IS NULL
        AND baseline.baseline_date IS NOT NULL
        AND (
          (baseline.baseline_type = 'balance' AND entry.effective_from > baseline.baseline_date)
          OR (baseline.baseline_type = 'top_up' AND entry.effective_from >= baseline.baseline_date)
        )
     ),
     slips AS (
       SELECT
         COALESCE(sum(slip.amount), 0) AS amount,
         count(slip.amount)::int AS counted
       FROM baseline
       LEFT JOIN LATERAL (
         SELECT amount
         FROM fuel_slips
         WHERE voided_at IS NULL
           AND business_date >= baseline.baseline_date
         OFFSET 0
       ) AS slip ON baseline.baseline_date IS NOT NULL
     )
     SELECT baseline.baseline_type,
            baseline.baseline_date::text AS baseline_date,
            trim(to_char(baseline.baseline_amount, '${MONEY}')) AS baseline_amount,
            trim(to_char(top_ups.amount, '${MONEY}')) AS top_ups,
            top_ups.counted AS top_up_count,
            trim(to_char(slips.amount, '${MONEY}')) AS slips,
            slips.counted AS slip_count,
            trim(to_char(baseline.baseline_amount + top_ups.amount - slips.amount, '${MONEY}')) AS remaining,
            (baseline.baseline_amount + top_ups.amount - slips.amount) < 0 AS overdrawn
     FROM baseline
     CROSS JOIN top_ups
     CROSS JOIN slips`;

/**
 * WHY: finance reads one remaining figure. The SQL stays on creditSummarySql so the explain
 * script measures this statement and not a shorter copy.
 */
export async function readCreditSummary(pool: Pool): Promise<CreditSummary> {
  const result = await pool.query<SummaryRow>(creditSummarySql);
  const row = result.rows[0];
  if (!row) {
    throw new Error('Credit summary returned no row.');
  }
  return {
    baselineType: row.baseline_type,
    baselineDate: row.baseline_date,
    baselineAmount: row.baseline_amount,
    topUpsSinceBaseline: row.top_ups,
    topUpCount: Number(row.top_up_count),
    slipsSinceBaseline: row.slips,
    slipCount: Number(row.slip_count),
    remaining: row.remaining,
    overdrawn: row.overdrawn,
  };
}

export async function insertCredit(
  client: PoolClient,
  input: {
    enteredBy: string;
    type: CreditType;
    amount: string;
    effectiveFrom: string;
    note: string | null;
  },
): Promise<CreditEntry> {
  const result = await client.query<EntryRow>(
    `INSERT INTO engen_credit (entered_by, type, amount, effective_from, note)
     VALUES ($1, $2, $3::numeric, $4::date, $5)
     RETURNING id,
               type,
               trim(to_char(amount, '${MONEY}')) AS amount,
               effective_from::text,
               note,
               created_at,
               voided_at`,
    [input.enteredBy, input.type, input.amount, input.effectiveFrom, input.note],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('Credit insert returned no row.');
  }
  return mapEntry(row);
}

export async function lockCredit(client: PoolClient, id: string): Promise<CreditEntry | null> {
  const result = await client.query<EntryRow>(
    `${entrySelect}
     WHERE id = $1
     FOR UPDATE`,
    [id],
  );
  const row = result.rows[0];
  return row ? mapEntry(row) : null;
}

/**
 * WHY: a void keeps the row so a later summary can fall back to the earlier snapshot.
 * The lock is held until the audit row commits, so two voids cannot both succeed.
 */
export async function markCreditVoided(client: PoolClient, id: string): Promise<CreditEntry> {
  const result = await client.query<EntryRow>(
    `UPDATE engen_credit
     SET voided_at = now()
     WHERE id = $1
       AND voided_at IS NULL
     RETURNING id,
               type,
               trim(to_char(amount, '${MONEY}')) AS amount,
               effective_from::text,
               note,
               created_at,
               voided_at`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('Credit void returned no row.');
  }
  return mapEntry(row);
}
