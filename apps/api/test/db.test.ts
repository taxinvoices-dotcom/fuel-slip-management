import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createPool } from '../src/db/pool.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { withTransaction } from '../src/db/tx.ts';

/**
 * WHY: a client that is not released stays checked out. idleCount then stays below totalCount,
 * which is the pool leak the helper has to prevent. Wrapping pool.connect would call itself
 * again, because node-pg's promise form calls this.connect.
 */
function expectClientReleased(pool: Pool): void {
  expect(pool.waitingCount).toBe(0);
  expect(pool.idleCount).toBe(pool.totalCount);
}

describe('database access', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16').start();
    await runMigrations(container.getConnectionUri(), 'up');
    pool = createPool(container.getConnectionUri());
  });

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  it('keeps a numeric sum as the text 0.30', async () => {
    const result = await pool.query<{ total: string }>(
      'SELECT (0.10::numeric + 0.20::numeric) AS total',
    );
    const total = result.rows[0]?.total;
    expect(typeof total).toBe('string');
    expect(total).toBe('0.30');
  });

  it('rolls a failed transaction back and releases the client', async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO users (name, email, role, password_hash)
           VALUES ('Tx', 'tx@example.com', 'driver', 'not-a-real-hash')`,
        );
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');

    const left = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM users WHERE email = 'tx@example.com'`,
    );
    expect(left.rows[0]?.n).toBe('0');
    expectClientReleased(pool);
  });

  it('commits a transaction at the requested isolation level and releases the client', async () => {
    const level = await withTransaction(
      pool,
      async (client) => {
        await client.query(
          `INSERT INTO users (name, email, role, password_hash)
           VALUES ('Tx', 'kept@example.com', 'driver', 'not-a-real-hash')`,
        );
        const shown = await client.query<{ transaction_isolation: string }>(
          'SHOW transaction_isolation',
        );
        return shown.rows[0]?.transaction_isolation;
      },
      'serializable',
    );

    const left = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM users WHERE email = 'kept@example.com'`,
    );
    expect(level).toBe('serializable');
    expect(left.rows[0]?.n).toBe('1');
    expectClientReleased(pool);
    await pool.query(`DELETE FROM users WHERE email = 'kept@example.com'`);
    expectClientReleased(pool);
  });
});
