import type { Pool, PoolClient } from 'pg';

/**
 * WHY: a seed writes users, vehicles and slips together. If the slip insert fails, the
 * earlier users must disappear too, or the next run stops on the email and leaves an
 * empty account list. When ROLLBACK itself fails the connection is broken, so it is
 * destroyed instead of returned to the pool.
 */
export async function withSeedTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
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
