import { statement, type SqlClient } from '../../db/repository.ts';

const selectOne = statement<{ '?column?': number }, readonly []>('SELECT 1');

/**
 * WHY: readiness is a constant statement. It lives here so the route file does not grow its own
 * SQL, and a later edit cannot hide a parameter inside the text.
 */
export function selectOneReady(db: SqlClient): Promise<unknown> {
  return selectOne(db, []);
}
