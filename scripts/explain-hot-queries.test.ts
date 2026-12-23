import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarySql } from '../apps/api/src/modules/totals/queries.ts';
import {
  DEFAULT_BUDGET_MS,
  explainTargetRefusal,
  formatMeasurementTable,
  hotQueries,
  measureQuery,
  measurementProblems,
  recordedMeasurement,
  type PlanNode,
} from './explain-hot-queries.ts';

const sample = {
  today: '2026-12-18',
  from: '2026-11-18',
  driverId: '00000000-0000-4000-8000-000000000001',
  vehicleId: '00000000-0000-4000-8000-000000000002',
  amount: '150.00',
  checksum: 'ab'.repeat(32),
};

function scan(type: string, relation: string, rows = 1, loops = 1): PlanNode {
  return {
    'Node Type': type,
    'Relation Name': relation,
    'Actual Rows': rows,
    'Actual Loops': loops,
    'Shared Hit Blocks': 4,
    'Shared Read Blocks': 1,
  };
}

/**
 * WHY: the plan fixtures name a query. Looking it up here keeps a renamed query from
 * silently measuring a different statement.
 */
function byName(name: string) {
  const query = hotQueries(sample).find((item) => item.name === name);
  if (query === undefined) {
    throw new Error(`Missing hot query ${name}`);
  }
  return query;
}

describe('explain hot queries', () => {
  it('refuses production and a database that is not the 500000-slip set', () => {
    assert.equal(
      explainTargetRefusal({
        nodeEnv: 'production',
        databaseUrl: 'postgresql://fsms@localhost/fsms',
        slipCount: 500_000,
      }),
      'Refusing to explain queries against a production database.',
    );
    assert.match(
      explainTargetRefusal({
        nodeEnv: 'development',
        databaseUrl: 'postgresql://fsms@db.prod.example/fsms',
        slipCount: 500_000,
      }) ?? '',
      /production/,
    );
    assert.match(
      explainTargetRefusal({
        nodeEnv: 'development',
        databaseUrl: 'postgresql://fsms@localhost/fsms',
        slipCount: 12,
      }) ?? '',
      /500000/,
    );
    assert.equal(
      explainTargetRefusal({
        nodeEnv: 'development',
        databaseUrl: 'postgresql://fsms@localhost/fsms',
        slipCount: 500_353,
      }),
      null,
    );
  });

  it('lists every hot query at the default budget and uses the summary statement', () => {
    const queries = hotQueries(sample);
    assert.deepEqual(
      queries.map((query) => query.name),
      [
        'totals summary',
        'totals by period (day)',
        'totals by period (week)',
        'totals by period (month)',
        'series',
        'search by date range',
        'search by driver',
        'search by amount',
        'search by vehicle',
        "driver's own list",
        'review queue count',
        'duplicate check by checksum',
        'duplicate check by amount and date',
        'credit summary',
      ],
    );
    assert.equal(
      queries.every((query) => query.budgetMs === DEFAULT_BUDGET_MS),
      true,
    );
    assert.equal(queries[0]?.sql, summarySql());
    assert.equal(queries[0]?.indexOnly, true);
    assert.equal(queries[13]?.indexOnly, false);
    assert.match(queries[5]?.sql ?? '', /business_date >=/);
    assert.match(queries[7]?.sql ?? '', /amount =/);
    assert.match(queries[8]?.sql ?? '', /vehicle_id =/);
  });

  it('fails a sequential scan, a parallel sequential scan, a slow plan, and a totals heap scan', () => {
    const seq = measureQuery(byName('search by date range'), [
      {
        Plan: {
          'Node Type': 'Limit',
          'Shared Hit Blocks': 10,
          'Shared Read Blocks': 2,
          Plans: [scan('Seq Scan', 'fuel_slips', 20, 1)],
        },
        'Execution Time': 12,
      },
    ]);
    assert.deepEqual(measurementProblems(seq), ['Seq Scan on fuel_slips']);
    assert.equal(seq.planType, 'Seq Scan');
    assert.equal(seq.rowsScanned, 20);
    assert.equal(seq.buffersHit, 10);
    assert.equal(seq.buffersRead, 2);

    const parallel = measureQuery(byName('review queue count'), [
      {
        Plan: {
          'Node Type': 'Gather',
          Plans: [scan('Parallel Seq Scan', 'fuel_slips', 100, 2)],
        },
        'Execution Time': 10,
      },
    ]);
    assert.deepEqual(measurementProblems(parallel), ['Seq Scan on fuel_slips']);
    assert.equal(parallel.rowsScanned, 200);

    const otherTable = measureQuery(byName('review queue count'), [
      {
        Plan: scan('Seq Scan', 'users', 3, 1),
        'Execution Time': 1,
      },
    ]);
    assert.deepEqual(measurementProblems(otherTable), []);
    assert.equal(otherTable.rowsScanned, 0);

    const slow = measureQuery(byName("driver's own list"), [
      {
        Plan: scan('Index Scan', 'fuel_slips', 21, 1),
        'Execution Time': 50.01,
      },
    ]);
    assert.match(measurementProblems(slow)[0] ?? '', /exceeds 50 ms/);

    const onBudget = measureQuery(byName("driver's own list"), [
      {
        Plan: scan('Index Only Scan', 'fuel_slips', 21, 1),
        'Execution Time': 50,
      },
    ]);
    assert.deepEqual(measurementProblems(onBudget), []);

    const heap = measureQuery(byName('totals summary'), [
      {
        Plan: {
          'Node Type': 'Aggregate',
          Plans: [scan('Bitmap Heap Scan', 'fuel_slips', 300, 30)],
        },
        'Execution Time': 12,
      },
    ]);
    assert.equal(heap.rowsScanned, 9000);
    assert.deepEqual(measurementProblems(heap), ['totals query did not use an index-only scan']);

    const covered = measureQuery(byName('totals summary'), [
      {
        Plan: scan('Index Only Scan', 'fuel_slips', 40, 1),
        'Execution Time': 8,
      },
    ]);
    assert.deepEqual(measurementProblems(covered), []);
  });

  it('keeps the warm execution and still fails a cold sequential scan', () => {
    const cold = measureQuery(byName('totals summary'), [
      {
        Plan: scan('Seq Scan', 'fuel_slips', 500_000, 1),
        'Execution Time': 300,
      },
    ]);
    const warm = measureQuery(byName('totals summary'), [
      {
        Plan: scan('Index Only Scan', 'fuel_slips', 40, 1),
        'Execution Time': 8,
      },
    ]);
    const recorded = recordedMeasurement(cold, warm);
    assert.equal(recorded.executionMs, 8);
    assert.equal(recorded.planType, 'Index Only Scan');
    assert.deepEqual(measurementProblems(recorded), ['Seq Scan on fuel_slips']);
  });

  it('prints the measurement columns', () => {
    const row = measureQuery(byName('duplicate check by checksum'), [
      {
        Plan: scan('Index Scan', 'fuel_slips', 1, 1),
        'Execution Time': 1.2,
      },
    ]);
    const table = formatMeasurementTable([row]);
    assert.match(table, /query\s+plan type\s+execution ms\s+rows scanned\s+buffers hit\/read/);
    assert.match(table, /duplicate check by checksum\s+Index Scan\s+1\.20\s+1\s+4\/1/);
  });
});
