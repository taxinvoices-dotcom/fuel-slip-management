import type { Pool, PoolClient } from 'pg';

export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

const beginSql: Record<IsolationLevel, string> = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

/**
 * WHY: a slip and its audit row have to commit together. A thrown error rolls the work back,
 * so a saved slip cannot exist without the history row. The client is released on every path,
 * including a failed rollback, or the pool of 20 connections fills and later drivers wait.
 * The isolation level is one of three fixed statements. It is not built from a request value.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  isolationLevel?: IsolationLevel,
): Promise<T> {
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query(isolationLevel === undefined ? 'BEGIN' : beginSql[isolationLevel]);
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // WHY: a failed statement aborts the transaction. ROLLBACK returns the session to a
      // usable state before the client goes back to the pool. A dead connection is removed
      // instead of being handed to the next driver.
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }
      throw error;
    }
  } finally {
    client.release(destroyClient ? new Error('rollback failed') : undefined);
  }
}
