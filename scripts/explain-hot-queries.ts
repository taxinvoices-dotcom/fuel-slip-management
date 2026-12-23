import { config as loadDotenv } from 'dotenv';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { creditSummarySql } from '../apps/api/src/modules/credit/queries.ts';
import { reviewQueueCountSql } from '../apps/api/src/modules/mail/deliver.ts';
import {
  financeSearchSql,
  FINANCE_SLIP_PAGE_SIZE,
  slipWhere,
} from '../apps/api/src/modules/slips/finance.ts';
import {
  amountDuplicateSql,
  checksumDuplicateSql,
  OWN_SLIP_PAGE_SIZE,
  ownSlipListSql,
} from '../apps/api/src/modules/slips/queries.ts';
import { periodSql, seriesSql, summarySql } from '../apps/api/src/modules/totals/queries.ts';

export const DEFAULT_BUDGET_MS = 50;
export const PERF_SLIP_MINIMUM = 500_000;

const TOTALS_NAMES = new Set([
  'totals summary',
  'totals by period (day)',
  'totals by period (week)',
  'totals by period (month)',
  'series',
]);

export type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};

export type HotQuery = {
  name: string;
  sql: string;
  params: readonly unknown[];
  budgetMs: number;
  indexOnly: boolean;
};

export type ExplainSample = {
  today: string;
  from: string;
  driverId: string;
  vehicleId: string;
  amount: string;
  checksum: string;
};

export type Measured = {
  name: string;
  planType: string;
  executionMs: number;
  rowsScanned: number;
  buffersHit: number;
  buffersRead: number;
  budgetMs: number;
  seqScan: boolean;
  indexOnlyRequired: boolean;
  indexOnly: boolean;
};

/**
 * WHY: EXPLAIN ANALYZE runs the statement. A URL or process marked production is a real
 * ledger, and a sequential read there would compete with drivers uploading slips. The
 * check looks at the address text and NODE_ENV, and the message never repeats the URL
 * because that URL contains the database password.
 */
export function explainTargetRefusal(input: {
  nodeEnv: string | undefined;
  databaseUrl: string;
  slipCount: number;
}): string | null {
  if (input.nodeEnv === 'production' || /prod/i.test(input.databaseUrl)) {
    return 'Refusing to explain queries against a production database.';
  }
  if (!Number.isFinite(input.slipCount) || input.slipCount < PERF_SLIP_MINIMUM) {
    return `This database has ${String(input.slipCount)} slips. Load the 500000-slip set before explaining hot queries.`;
  }
  return null;
}

/**
 * WHY: a search in the script must be the search finance runs. Building it here keeps
 * the date, driver, amount, and vehicle lookups on financeSearchSql and slipWhere.
 * The page asks for one extra row so the plan includes the lookahead the handler uses.
 */
function searchQuery(name: string, filters: Parameters<typeof slipWhere>[0]): HotQuery {
  const params: unknown[] = [];
  const where = slipWhere(filters, params);
  params.push(FINANCE_SLIP_PAGE_SIZE + 1);
  return {
    name,
    sql: financeSearchSql(where, `$${params.length}`),
    params,
    budgetMs: DEFAULT_BUDGET_MS,
    indexOnly: false,
  };
}

/**
 * WHY: these are the statements a finance user or a driver hits on an ordinary screen.
 * The totals statements are the ones that must be index-only after VACUUM, because a
 * bitmap heap scan can still be quick while reading table pages the visibility map
 * was meant to skip. Every budget starts at 50 ms and can be raised on that query alone.
 */
export function hotQueries(sample: ExplainSample): HotQuery[] {
  const totals = (name: string, sql: string, params: readonly unknown[]): HotQuery => ({
    name,
    sql,
    params,
    budgetMs: DEFAULT_BUDGET_MS,
    indexOnly: TOTALS_NAMES.has(name),
  });
  const noFilter = [null, null, null] as const;
  return [
    totals('totals summary', summarySql(), [1, ...noFilter]),
    totals('totals by period (day)', periodSql('none'), [sample.today, 1, 'day', ...noFilter]),
    totals('totals by period (week)', periodSql('none'), [sample.today, 1, 'week', ...noFilter]),
    totals('totals by period (month)', periodSql('none'), [sample.today, 1, 'month', ...noFilter]),
    totals('series', seriesSql('day'), [sample.from, sample.today, ...noFilter]),
    searchQuery('search by date range', {
      from: sample.from,
      to: sample.today,
      includeVoided: false,
    }),
    searchQuery('search by driver', { driverId: sample.driverId, includeVoided: false }),
    searchQuery('search by amount', { amountExact: sample.amount, includeVoided: false }),
    searchQuery('search by vehicle', { vehicleId: sample.vehicleId, includeVoided: false }),
    {
      name: "driver's own list",
      sql: ownSlipListSql,
      params: [sample.driverId, null, null, OWN_SLIP_PAGE_SIZE + 1],
      budgetMs: DEFAULT_BUDGET_MS,
      indexOnly: false,
    },
    {
      name: 'review queue count',
      sql: reviewQueueCountSql,
      params: [],
      budgetMs: DEFAULT_BUDGET_MS,
      indexOnly: false,
    },
    {
      name: 'duplicate check by checksum',
      sql: checksumDuplicateSql,
      params: [sample.driverId, sample.checksum],
      budgetMs: DEFAULT_BUDGET_MS,
      indexOnly: false,
    },
    {
      name: 'duplicate check by amount and date',
      sql: amountDuplicateSql,
      params: [sample.driverId, sample.amount, sample.vehicleId],
      budgetMs: DEFAULT_BUDGET_MS,
      indexOnly: false,
    },
    {
      name: 'credit summary',
      sql: creditSummarySql,
      params: [],
      budgetMs: DEFAULT_BUDGET_MS,
      indexOnly: false,
    },
  ];
}

/**
 * WHY: EXPLAIN JSON nests the real scan under Limit, Aggregate, or Gather. A check that
 * only read the top node would miss a sequential scan hiding under a sort.
 */
export function walkPlan(node: PlanNode, visit: (node: PlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) {
    walkPlan(child, visit);
  }
}

function fuelSlipNodes(root: PlanNode): PlanNode[] {
  const nodes: PlanNode[] = [];
  walkPlan(root, (node) => {
    if (node['Relation Name'] === 'fuel_slips') {
      nodes.push(node);
    }
  });
  return nodes;
}

function isSeqScan(node: PlanNode): boolean {
  return node['Node Type'] === 'Seq Scan' || node['Node Type'] === 'Parallel Seq Scan';
}

/**
 * WHY: the table should name the scan of fuel_slips, which is the scan the budget cares
 * about. A Limit or Aggregate on top would hide whether that scan was an index read.
 * When the statement never touches the table, the top node is the plan type.
 */
export function planTypeOf(root: PlanNode): string {
  const scans = fuelSlipNodes(root);
  if (scans.length === 0) {
    return root['Node Type'];
  }
  if (scans.some(isSeqScan)) {
    return 'Seq Scan';
  }
  const types: string[] = [];
  for (const scan of scans) {
    if (!types.includes(scan['Node Type'])) {
      types.push(scan['Node Type']);
    }
  }
  return types.join(', ');
}

/**
 * WHY: Actual Rows is per loop. A series probe that returns 300 rows thirty times has
 * scanned 9000 rows, and reporting 300 would make a large chart look cheap.
 */
export function rowsScanned(root: PlanNode): number {
  return fuelSlipNodes(root).reduce((sum, node) => {
    const rows = node['Actual Rows'] ?? 0;
    const loops = node['Actual Loops'] ?? 1;
    return sum + rows * loops;
  }, 0);
}

/**
 * WHY: index-only is true only when every visit to fuel_slips is an Index Only Scan.
 * One bitmap heap scan in the same plan still reads table pages, so the visibility map
 * did not cover the query.
 */
export function indexOnlyScan(root: PlanNode): boolean {
  const scans = fuelSlipNodes(root);
  return scans.length > 0 && scans.every((node) => node['Node Type'] === 'Index Only Scan');
}

export function seqScanOnFuelSlips(root: PlanNode): boolean {
  return fuelSlipNodes(root).some(isSeqScan);
}

/**
 * WHY: FORMAT JSON is an array of one statement. A missing Execution Time means the
 * server did not run the statement, and a budget check against zero would pass a plan
 * that never executed.
 */
export function readExplain(payload: unknown): { plan: PlanNode; executionMs: number } {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error('EXPLAIN returned no plan.');
  }
  const first: unknown = payload[0];
  if (typeof first !== 'object' || first === null) {
    throw new Error('EXPLAIN returned no plan.');
  }
  const plan = (first as { Plan?: unknown }).Plan;
  const executionMs = (first as { 'Execution Time'?: unknown })['Execution Time'];
  if (typeof plan !== 'object' || plan === null || typeof executionMs !== 'number') {
    throw new Error('EXPLAIN returned no plan.');
  }
  return { plan: plan as PlanNode, executionMs };
}

/**
 * WHY: VACUUM writes the visibility map and the table pages back to disk. The first
 * execution pays to read them. The budget is the next call, which is what the API
 * serves once those pages are cached. A sequential scan on the cold run still fails,
 * so a scan that only looks cheap after the cache is warm cannot pass.
 */
export function recordedMeasurement(first: Measured, second: Measured): Measured {
  return {
    ...second,
    seqScan: first.seqScan || second.seqScan,
  };
}

export function measureQuery(query: HotQuery, payload: unknown): Measured {
  const explained = readExplain(payload);
  return {
    name: query.name,
    planType: planTypeOf(explained.plan),
    executionMs: explained.executionMs,
    rowsScanned: rowsScanned(explained.plan),
    buffersHit: explained.plan['Shared Hit Blocks'] ?? 0,
    buffersRead: explained.plan['Shared Read Blocks'] ?? 0,
    budgetMs: query.budgetMs,
    seqScan: seqScanOnFuelSlips(explained.plan),
    indexOnlyRequired: query.indexOnly,
    indexOnly: indexOnlyScan(explained.plan),
  };
}

/**
 * WHY: the script exits 1 for a sequential scan or a time over that query's budget.
 * Totals also fail when the scan is not index-only, because that is the check that
 * VACUUM made the visibility map usable. A fast bitmap heap scan would otherwise pass.
 */
export function measurementProblems(row: Measured): string[] {
  const problems: string[] = [];
  if (row.seqScan) {
    problems.push('Seq Scan on fuel_slips');
  }
  if (row.executionMs > row.budgetMs) {
    problems.push(
      `execution time ${row.executionMs.toFixed(2)} ms exceeds ${String(row.budgetMs)} ms`,
    );
  }
  if (row.indexOnlyRequired && !row.indexOnly) {
    problems.push('totals query did not use an index-only scan');
  }
  return problems;
}

/**
 * WHY: one padded row per query is the record of the run. The columns are the ones a
 * person compares across queries: the scan, the time, the rows, and the cache.
 */
export function formatMeasurementTable(rows: readonly Measured[]): string {
  const header = ['query', 'plan type', 'execution ms', 'rows scanned', 'buffers hit/read'];
  const body = rows.map((row) => [
    row.name,
    row.planType,
    row.executionMs.toFixed(2),
    String(row.rowsScanned),
    `${String(row.buffersHit)}/${String(row.buffersRead)}`,
  ]);
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...body.map((line) => line[index]?.length ?? 0)),
  );
  const render = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ');
  return [render(header), ...body.map((line) => render(line))].join('\n').concat('\n');
}

/**
 * WHY: the cold run and the warm run must read the plan the same way. A second parser
 * could treat a string payload as empty and report a fast query that never executed.
 */
async function explainQuery(pool: Pool, query: HotQuery): Promise<Measured> {
  const explained = await pool.query<{ 'QUERY PLAN': unknown }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`,
    [...query.params],
  );
  const payload = explained.rows[0]?.['QUERY PLAN'];
  const parsed: unknown = typeof payload === 'string' ? JSON.parse(payload) : payload;
  return measureQuery(query, parsed);
}

type SampleRow = {
  today: string;
  from_date: string;
  driver_id: string;
  vehicle_id: string;
  amount: string;
  photo_checksum: string;
};

/**
 * WHY: parameters have to be values that exist in the loaded set. A random driver id
 * would explain an empty index lookup and hide the plan finance sees for a real person.
 * The newest performance slip supplies the driver, vehicle, amount, and checksum.
 */
async function loadSample(pool: Pool): Promise<ExplainSample> {
  const result = await pool.query<SampleRow>(
    `SELECT today::text AS today,
            (today - 30)::text AS from_date,
            driver_id,
            vehicle_id,
            amount,
            photo_checksum
     FROM (
       SELECT (now() AT TIME ZONE 'Africa/Johannesburg')::date AS today,
              slip.driver_id,
              slip.vehicle_id,
              slip.amount::text AS amount,
              slip.photo_checksum
       FROM fuel_slips AS slip
       JOIN users AS driver ON driver.id = slip.driver_id
       WHERE driver.email LIKE 'perf-driver-%@example.com'
         AND slip.vehicle_id IS NOT NULL
       ORDER BY slip.uploaded_at DESC
       LIMIT 1
     ) AS sample`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('No performance slip was found. Load the 500000-slip set first.');
  }
  return {
    today: row.today,
    from: row.from_date,
    driverId: row.driver_id,
    vehicleId: row.vehicle_id,
    amount: row.amount,
    checksum: row.photo_checksum,
  };
}

function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: this is the npm command. It vacuums first so an index-only scan is actually
 * available, explains each hot query twice, and records the second time. A failure
 * exits 1. Database errors are reduced to the SQLSTATE so a statement is not printed.
 */
async function main(): Promise<void> {
  const early = explainTargetRefusal({
    nodeEnv: process.env.NODE_ENV,
    databaseUrl: process.env.DATABASE_URL ?? '',
    slipCount: PERF_SLIP_MINIMUM,
  });
  if (early !== null && process.env.NODE_ENV === 'production') {
    throw new Error(early);
  }
  loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env') });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is missing. Copy .env.example to .env.');
  }
  const refused = explainTargetRefusal({
    nodeEnv: process.env.NODE_ENV,
    databaseUrl,
    slipCount: PERF_SLIP_MINIMUM,
  });
  if (refused !== null && refused.startsWith('Refusing')) {
    throw new Error(refused);
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1, statement_timeout: 0 });
  try {
    await pool.query('VACUUM (ANALYZE) fuel_slips');
    const counted = await pool.query<{ slips: string }>(
      `SELECT count(*)::bigint AS slips FROM fuel_slips`,
    );
    const slipCount = Number(counted.rows[0]?.slips ?? 0);
    const countRefusal = explainTargetRefusal({
      nodeEnv: process.env.NODE_ENV,
      databaseUrl,
      slipCount,
    });
    if (countRefusal !== null) {
      throw new Error(countRefusal);
    }
    const sample = await loadSample(pool);
    const measured: Measured[] = [];
    for (const query of hotQueries(sample)) {
      const cold = await explainQuery(pool, query);
      const warm = await explainQuery(pool, query);
      measured.push(recordedMeasurement(cold, warm));
    }
    process.stdout.write(formatMeasurementTable(measured));
    const problems = measured.flatMap((row) =>
      measurementProblems(row).map((problem) => `${row.name}: ${problem}`),
    );
    if (problems.length > 0) {
      process.stderr.write(`${problems.join('\n')}\n`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

if (isDirectRun('explain-hot-queries.ts')) {
  try {
    await main();
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code: unknown }).code
        : undefined;
    if (typeof code === 'string' && code.length > 0) {
      console.error(`Explain failed (${code}).`);
    } else if (error instanceof Error) {
      console.error(error.message);
    } else {
      console.error('Explain failed.');
    }
    process.exit(1);
  }
}
