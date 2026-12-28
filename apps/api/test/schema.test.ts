import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { startEmptyPostgres, type TestPostgres } from './containers.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.ts';

const indexNames = [
  'fuel_slips_totals_idx',
  'fuel_slips_driver_list_idx',
  'fuel_slips_latest_idx',
  'fuel_slips_vehicle_date_idx',
  'fuel_slips_photo_checksum_idx',
  'fuel_slips_likely_duplicate_idx',
  'fuel_slips_amount_idx',
  'fuel_slips_review_queue_idx',
  'fuel_slips_vehicle_latest_idx',
  'vehicles_registration_key',
  'engen_credit_effective_idx',
  'audit_log_entity_idx',
  'audit_log_actor_idx',
  'audit_log_at_idx',
  'notification_outbox_pending_idx',
  'session_expire_idx',
  'session_user_id_idx',
  'mfa_backup_code_user_idx',
  'users_list_idx',
  'vehicles_list_idx',
  'vehicles_active_registration_idx',
];

/**
 * WHY: a failed statement must name its SQLSTATE. Matching only the message would pass if a
 * missing table failed for an unrelated reason.
 */
async function expectSqlState(query: Promise<unknown>, code: string): Promise<void> {
  await expect(query).rejects.toMatchObject({ code });
}

describe('fuel slip schema', () => {
  let container: TestPostgres;
  let pool: Pool;
  let databaseUrl = '';

  beforeAll(async () => {
    // WHY: pg_stat_statements refuses to install unless the server loaded it at start.
    container = await startEmptyPostgres();
    databaseUrl = container.getConnectionUri();
    // WHY: shuffle can run a later test before the up-down-up case. The other cases
    // need the tables, and that case still migrates down and up on this same database.
    await runMigrations(databaseUrl, 'up');
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  /**
   * WHY: SET ROLE cannot take a bind parameter. The name is limited to the two migration
   * roles so a test cannot send an arbitrary identifier into the session.
   */
  async function asRole(
    role: 'fuel_app' | 'fuel_migrator',
    run: (client: PoolClient) => Promise<void>,
  ) {
    const client = await pool.connect();
    try {
      await client.query(`SET ROLE ${role}`);
      await run(client);
    } finally {
      await client.query('RESET ROLE');
      client.release();
    }
  }

  /**
   * WHY: every slip needs a driver, a photo, and an idempotency key. One helper keeps those
   * required columns out of the assertion that is actually under test.
   */
  async function insertDriver(email: string): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash)
       VALUES ('Test Driver', $1, 'driver', 'not-a-real-hash')
       RETURNING id`,
      [email],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error('driver insert returned no id');
    }
    return id;
  }

  /**
   * WHY: the photo key has to change when the idempotency test retries. Reusing the key would
   * fail the photo unique constraint and hide whether the driver-and-key rule is what rejected the row.
   */
  async function insertSlip(
    driverId: string,
    idempotencyKey: string,
    slipAt: string,
    amount = '150.00',
    photoKey = `photos/${idempotencyKey}`,
  ): Promise<{ business_date: string }> {
    const result = await pool.query<{ business_date: string }>(
      `INSERT INTO fuel_slips (
         driver_id, fuel_type, amount, photo_key, photo_checksum, photo_bytes, idempotency_key, slip_at
       ) VALUES ($1, 'petrol', $2, $3, $4, 1200, $5, $6)
       RETURNING business_date::text`,
      [driverId, amount, photoKey, 'a'.repeat(64), idempotencyKey, slipAt],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('slip insert returned no row');
    }
    return row;
  }

  it('migrates up, down, and up again', async () => {
    await runMigrations(databaseUrl, 'up');
    const present = await pool.query<{ name: string | null }>(
      `SELECT to_regclass('public.fuel_slips')::text AS name`,
    );
    expect(present.rows[0]?.name).toBe('fuel_slips');

    await runMigrations(databaseUrl, 'down');
    const gone = await pool.query<{ name: string | null }>(
      `SELECT to_regclass('public.fuel_slips')::text AS name`,
    );
    expect(gone.rows[0]?.name).toBeNull();
    const roles = await pool.query(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('fuel_app', 'fuel_migrator')`,
    );
    expect(roles.rows).toHaveLength(0);

    await runMigrations(databaseUrl, 'up');
    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const names = new Set(indexes.rows.map((row) => row.indexname));
    for (const indexName of indexNames) {
      expect(names.has(indexName)).toBe(true);
    }
  });

  it('rejects a zero or negative amount and a repeated idempotency key', async () => {
    const driverId = await insertDriver('amounts@example.com');
    await expectSqlState(insertSlip(driverId, randomUUID(), '2026-12-01T10:00:00Z', '0'), '23514');
    await expectSqlState(insertSlip(driverId, randomUUID(), '2026-12-01T10:00:00Z', '-5'), '23514');

    const key = randomUUID();
    await insertSlip(driverId, key, '2026-12-01T10:00:00Z');
    await expectSqlState(
      insertSlip(driverId, key, '2026-12-01T11:00:00Z', '150.00', `photos/${key}-retry`),
      '23505',
    );
  });

  it('stores the South African business date from slip_at', async () => {
    const driverId = await insertDriver('dates@example.com');
    const nextDay = await insertSlip(driverId, randomUUID(), '2026-12-01T22:30:00Z');
    const sameDay = await insertSlip(driverId, randomUUID(), '2026-12-01T21:59:00Z');
    expect(nextDay.business_date).toBe('2026-12-02');
    expect(sameDay.business_date).toBe('2026-12-01');
  });

  it('moves the review tally only when the slip transaction commits', async () => {
    // WHY: the tally row is the queue every upload updates. The count has to follow the
    // commit, and a rolled-back insert must leave the badge where it was. Reading inside
    // the open transaction shows the update waits until commit, so the row is not locked
    // for the audit and outbox writes that follow the slip insert.
    const driverId = await insertDriver('tally@example.com');
    const before = await pool.query<{ awaiting: number }>(
      `SELECT awaiting FROM fuel_slip_review_tally WHERE id`,
    );
    const start = before.rows[0]?.awaiting;
    expect(start).toEqual(expect.any(Number));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO fuel_slips (
           driver_id, fuel_type, amount, photo_key, photo_checksum, photo_bytes, idempotency_key, slip_at
         ) VALUES ($1, 'petrol', '12.00', $2, $3, 1200, $4, '2026-12-01T10:00:00Z')`,
        [driverId, `photos/${randomUUID()}`, 'b'.repeat(64), randomUUID()],
      );
      const during = await client.query<{ awaiting: number }>(
        `SELECT awaiting FROM fuel_slip_review_tally WHERE id`,
      );
      expect(during.rows[0]?.awaiting).toBe(start);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const afterRollback = await pool.query<{ awaiting: number }>(
      `SELECT awaiting FROM fuel_slip_review_tally WHERE id`,
    );
    expect(afterRollback.rows[0]?.awaiting).toBe(start);

    await insertSlip(driverId, randomUUID(), '2026-12-01T10:00:00Z');
    const afterCommit = await pool.query<{ awaiting: number }>(
      `SELECT awaiting FROM fuel_slip_review_tally WHERE id`,
    );
    expect(afterCommit.rows[0]?.awaiting).toBe((start ?? 0) + 1);
  });

  it('blocks audit changes and deletes by the application role', async () => {
    const driverId = await insertDriver('audit@example.com');
    await insertSlip(driverId, randomUUID(), '2026-12-01T10:00:00Z');
    await pool.query(`INSERT INTO audit_log (action, entity_type) VALUES ('create', 'fuel_slip')`);

    await expectSqlState(pool.query(`UPDATE audit_log SET action = 'rewrite'`), 'P0001');
    await expectSqlState(pool.query(`DELETE FROM audit_log`), 'P0001');

    await asRole('fuel_migrator', async (client) => {
      await expectSqlState(client.query(`UPDATE audit_log SET action = 'rewrite'`), 'P0001');
      await expectSqlState(client.query(`DELETE FROM audit_log`), 'P0001');
    });

    await asRole('fuel_app', async (client) => {
      await expectSqlState(client.query(`UPDATE audit_log SET action = 'rewrite'`), '42501');
      await expectSqlState(client.query(`DELETE FROM audit_log`), '42501');
      await expectSqlState(client.query(`DELETE FROM fuel_slips`), '42501');
      await client.query(
        `INSERT INTO "session" (sid, sess, expire) VALUES ('sid-1', '{"cookie":{}}', now())`,
      );
      await client.query(`DELETE FROM "session" WHERE sid = 'sid-1'`);
    });
  });

  it('uses the totals index and the driver list index', async () => {
    const driverId = await insertDriver('plans@example.com');
    await insertSlip(driverId, randomUUID(), '2026-12-01T22:30:00Z');
    const client = await pool.connect();
    try {
      // WHY: an empty-enough table can prefer a sequential scan. Turning that off shows whether
      // the index can serve the query at all. The session flag is reset before the connection
      // returns to the pool, or the next test would plan against a different setting.
      await client.query('SET enable_seqscan = off');
      const totals = await client.query(
        `EXPLAIN SELECT sum(amount)
         FROM fuel_slips
         WHERE voided_at IS NULL AND business_date = $1 AND fuel_type = 'petrol'`,
        ['2026-12-02'],
      );
      const driverList = await client.query(
        `EXPLAIN SELECT id
         FROM fuel_slips
         WHERE driver_id = $1
         ORDER BY uploaded_at DESC, id DESC
         LIMIT 50`,
        [driverId],
      );
      const totalsPlan = totals.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      const driverPlan = driverList.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      expect(totalsPlan).toContain('fuel_slips_totals_idx');
      expect(driverPlan).toContain('fuel_slips_driver_list_idx');
      const userList = await client.query(
        `EXPLAIN SELECT id FROM users ORDER BY created_at DESC, id DESC LIMIT 50`,
      );
      const activePlates = await client.query(
        `EXPLAIN SELECT id, registration FROM vehicles WHERE is_active = true ORDER BY registration LIMIT 50`,
      );
      const userPlan = userList.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      const platePlan = activePlates.rows.map((row) => String(row['QUERY PLAN'])).join('\n');
      expect(userPlan).toContain('users_list_idx');
      expect(platePlan).toContain('vehicles_active_registration_idx');
    } finally {
      await client.query('RESET enable_seqscan');
      client.release();
    }
  });
});
