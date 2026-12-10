import type { QueryResultRow } from 'pg';

export type SqlClient = {
  query: (text: string, params?: readonly unknown[]) => Promise<{ rows: QueryResultRow[] }>;
};

/**
 * WHY: a module keeps its SQL in queries.ts and runs it through this function. The text is a
 * constant and the values travel as parameters, so a driver's email cannot be joined into the
 * statement. The rows come back with the type the module asked for.
 */
export function statement<TRow extends QueryResultRow, TParams extends readonly unknown[]>(
  text: string,
): (db: SqlClient, params: TParams) => Promise<TRow[]> {
  return async (db, params) => {
    const result = await db.query(text, params);
    return result.rows as TRow[];
  };
}
