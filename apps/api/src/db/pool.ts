import { performance } from 'node:perf_hooks';
import { Pool, types, type QueryResultRow } from 'pg';

const NUMERIC_OID = 1700;
const SLOW_QUERY_MS = 200;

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
 * WHY: each setting stops a different outage.
 * max 20 keeps one small API from opening enough connections to fill the database.
 * idleTimeoutMillis 30000 returns unused connections so an idle night does not hold them.
 * connectionTimeoutMillis 2000 fails a request when the database does not answer, instead of queueing drivers behind a hung connect.
 * statement_timeout 5000 cancels a runaway query on the server so one slip total cannot occupy a connection forever.
 */
export function createPool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
  });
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
