import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPostgres, type TestPostgres } from './containers.ts';
import {
  createCredit,
  createSlip,
  createUser,
  createVehicle,
  useFactoryPool,
} from './factories.ts';

describe('test factories', () => {
  let postgres: TestPostgres;
  let pool: Pool;

  beforeAll(async () => {
    postgres = await startPostgres();
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    useFactoryPool(pool);
  });

  afterAll(async () => {
    await pool.end();
    await postgres.stop();
  });

  it('creates a user for the role the test asked for', async () => {
    const driver = await createUser('driver');
    const finance = await createUser('finance');
    expect(driver.role).toBe('driver');
    expect(finance.role).toBe('finance');
    expect(driver.email).not.toBe(finance.email);
    const stored = await pool.query<{ role: string }>(
      `SELECT role::text AS role FROM users WHERE id = $1`,
      [driver.id],
    );
    expect(stored.rows[0]?.role).toBe('driver');
  });

  it('creates a vehicle, a slip, and a credit row with defaults', async () => {
    const vehicle = await createVehicle();
    const slip = await createSlip({ vehicleId: vehicle.id, amount: '80.50' });
    const credit = await createCredit({ amount: '200.00', type: 'top_up' });
    expect(vehicle.registration.length).toBeGreaterThan(0);
    expect(slip.amount).toBe('80.50');
    expect(slip.businessDate).toBe('2026-12-01');
    expect(credit.amount).toBe('200.00');
    expect(credit.effectiveFrom).toBe('2026-12-01');
  });

  it('places a slip on the next Johannesburg day at 22:00 UTC', async () => {
    const slip = await createSlip({ slipAt: '2026-12-01T22:00:00.000Z' });
    expect(slip.businessDate).toBe('2026-12-02');
  });
});
