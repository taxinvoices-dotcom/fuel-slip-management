import { performance } from 'node:perf_hooks';
import { Pool, types, type QueryResultRow } from 'pg';
import { observeDbQuery } from '../metrics.ts';

const NUMERIC_OID = 1700;
const SLOW_QUERY_MS = 200;

/** Each API process and the worker open at most this many connections when DB_POOL_MAX is unset. */
export const DEFAULT_POOL_MAX = 10;

/** A statement running longer than this is cancelled when DB_STATEMENT_TIMEOUT_MS is unset. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;

/** A checkout waits this long for a free connection when DB_CONNECTION_TIMEOUT_MS is unset. */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 2_000;

export type PoolCounts = {
  total: number;
  idle: number;
  waiting: number;
};

export type QueryLog = {
  debug: (fields: { durationMs: number; sql: string }, message: string) => void;
  warn: (fields: { durationMs: number; sql: string }, message: string) => void;
};

export type QueryRunner = {
  query: (text: string, params?: readonly unknown[]) => Promise<{ rows: QueryResultRow[] }>;
};

/**
 * WHY: node-pg can be told to turn a NUMERIC into a JavaScript number. That is the same error
 * as 0.1 + 0.2. The database text is kept as a string, and money maths stays in the shared helper.
 */
types.setTypeParser(NUMERIC_OID, (value: string) => value);

/**
 * WHY: total, idle, and waiting say whether requests are stuck before they reach SQL.
 * A non-zero waiting value under normal load means the pool is too small or a query is too slow.
 * The counts are gauges. They do not include the connection string, which holds the password.
 */
export function poolCounts(pool: {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}): PoolCounts {
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  };
}

/**
 * WHY: each setting stops a different outage.
 * max comes from DB_POOL_MAX and defaults to 10 so one process cannot fill max_connections.
 * idleTimeoutMillis 30000 returns unused connections so an idle night does not hold them.
 * connectionTimeoutMillis defaults to 2000 and fails a request when the database does not answer,
 * instead of queueing drivers behind a hung connect.
 * statement_timeout defaults to 5000 and cancels a runaway query so one slip total cannot
 * occupy a connection forever. A burst that queues on the review tally row needs a longer
 * value, which the scale file sets. The default stays five seconds.
 */
export function createPool(
  connectionString: string,
  max = DEFAULT_POOL_MAX,
  timeouts: { statementTimeoutMs?: number; connectionTimeoutMs?: number } = {},
): Pool {
  const pool = new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: timeouts.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    statement_timeout: timeouts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
  });
  // WHY: every pool.query is timed here, including callers that do not use createQuery.
  // The label is the statement shape. The connection string, which holds the password, is not SQL.
  const run = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  pool.query = ((...args: unknown[]) => {
    const started = performance.now();
    const pending = run(...args);
    const first = args[0];
    const sql =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object' && 'text' in first && typeof first.text === 'string'
          ? first.text
          : '';
    if (
      pending &&
      typeof pending === 'object' &&
      'finally' in pending &&
      typeof pending.finally === 'function'
    ) {
      return pending.finally(() => {
        observeDbQuery(sql, (performance.now() - started) / 1000);
      });
    }
    return pending;
  }) as Pool['query'];
  return pool;
}

/**
 * WHY: the pool opens connections on demand. One hundred finance logins then open dozens
 * of connections together, and a connect that misses DB_CONNECTION_TIMEOUT_MS becomes a
 * 500. Opening the pool before listen makes those logins reuse idle connections. A failed
 * warm still releases every client that did connect, so a down database cannot leak the pool.
 */
export async function warmPool(pool: Pool, count: number): Promise<number> {
  const size = Math.max(1, Math.min(count, pool.options.max ?? count));
  const settled = await Promise.allSettled(Array.from({ length: size }, () => pool.connect()));
  const clients = settled.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  try {
    const failed = settled.find((result) => result.status === 'rejected');
    if (failed && failed.status === 'rejected') {
      throw failed.reason instanceof Error
        ? failed.reason
        : new Error('The database pool could not be warmed.');
    }
    await Promise.all(clients.map((client) => client.query('SELECT 1')));
    return clients.length;
  } finally {
    for (const client of clients) {
      client.release();
    }
  }
}

/**
 * WHY: duration is logged for every statement, and a warning is the one a person should see.
 * The parameter values are never included. A logged amount or email would sit in the log store
 * after the request is gone. A statement over 200 ms is the one that will hurt a driver on 4G.
 */
export function createQuery(options: {
  run: QueryRunner['query'];
  logger: QueryLog;
  now?: () => number;
}): <T extends QueryResultRow>(text: string, params?: readonly unknown[]) => Promise<T[]> {
  const now = options.now ?? (() => performance.now());
  return async function query<T extends QueryResultRow>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<T[]> {
    const started = now();
    const result = await options.run(text, params);
    const durationMs = now() - started;
    const fields = { durationMs, sql: text };
    if (durationMs > SLOW_QUERY_MS) {
      options.logger.warn(fields, 'slow query');
    } else {
      options.logger.debug(fields, 'query');
    }
    return result.rows as T[];
  };
}
