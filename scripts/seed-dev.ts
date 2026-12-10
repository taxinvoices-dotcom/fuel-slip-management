import { config as loadDotenv } from 'dotenv';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';
import { hashPassword } from '../apps/api/src/modules/auth/password.ts';
import { withSeedTransaction } from './seed-db.ts';
import {
  assertSeedAllowed,
  SeedConfigError,
  SeedExistsError,
  seedFailureText,
} from './seed-guard.ts';
import { buildDevPlan, formatDevSeedOutput, type DevLogin, type DevPlan } from './seed-plan.ts';

export type DevSeedResult = {
  password: string;
  logins: DevLogin[];
};

/**
 * WHY: the module is imported by tests. Connecting on import would write into the
 * developer's database during the test run. Only a process launched as this file
 * should load .env and insert rows.
 */
function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: the admin email is the lock for this set. A second run should stop with a
 * clear sentence. Letting the unique constraint fail would quote the INSERT, and
 * that statement contains the password hash.
 */
async function alreadySeeded(client: PoolClient): Promise<boolean> {
  const existing = await client.query('SELECT 1 FROM users WHERE email = $1 LIMIT 1', [
    'admin@dev.example',
  ]);
  return (existing.rowCount ?? 0) > 0;
}

/**
 * WHY: slips and credits need the new ids. The role is cast in SQL because a text
 * parameter does not land in the enum by itself. must_change_password is false on
 * every row so the one printed password keeps working.
 */
async function insertUsers(
  client: PoolClient,
  plan: DevPlan,
  passwordHash: string,
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const user of plan.users) {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, must_change_password)
       VALUES ($1, $2, $3::user_role, $4, false)
       RETURNING id`,
      [user.name, user.email, user.role, passwordHash],
    );
    const id = inserted.rows[0]?.id;
    if (!id) {
      throw new Error('User insert returned no id.');
    }
    ids.set(user.email, id);
  }
  return ids;
}

/**
 * WHY: the plate is inserted with its spaces, and the database trigger removes them.
 * Ids stay in list order so a slip index still points at the vehicle it was planned for.
 */
async function insertVehicles(client: PoolClient, plan: DevPlan): Promise<string[]> {
  const ids: string[] = [];
  for (const vehicle of plan.vehicles) {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO vehicles (registration, description)
       VALUES ($1, $2)
       RETURNING id`,
      [vehicle.registration, vehicle.description],
    );
    const id = inserted.rows[0]?.id;
    if (!id) {
      throw new Error('Vehicle insert returned no id.');
    }
    ids.push(id);
  }
  return ids;
}

/**
 * WHY: verified and queried slips need the person who reviewed them, or the queue
 * looks untouched. Submitted slips stay unreviewed. The id is a parameter, never
 * pasted into the statement.
 */
function reviewerId(
  plan: DevPlan,
  ids: Map<string, string>,
  status: DevPlan['slips'][number]['status'],
): string | null {
  if (status === 'submitted') {
    return null;
  }
  const finance = plan.users.find((user) => user.role === 'finance');
  const id = finance ? ids.get(finance.email) : undefined;
  if (!id) {
    throw new Error('Finance user is missing.');
  }
  return id;
}

/**
 * WHY: amounts are decimal strings built from cents. uploaded_at matches the slip
 * time so the finance list spreads across the 90 days instead of one seed instant.
 * Photo keys are placeholders, unique, and not real objects.
 */
async function insertSlips(
  client: PoolClient,
  plan: DevPlan,
  ids: Map<string, string>,
  vehicleIds: string[],
): Promise<void> {
  const drivers = plan.users.filter((user) => user.role === 'driver');
  for (const slip of plan.slips) {
    const driver = drivers[slip.driverIndex];
    const driverId = driver ? ids.get(driver.email) : undefined;
    const vehicleId = vehicleIds[slip.vehicleIndex];
    if (!driverId || !vehicleId) {
      throw new Error('Slip is missing a driver or a vehicle.');
    }
    const reviewedBy = reviewerId(plan, ids, slip.status);
    const reviewedAt =
      reviewedBy === null ? null : new Date(slip.slipAt.getTime() + 2 * 60 * 60 * 1000);
    await client.query(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, litres, slip_at, uploaded_at,
         photo_key, photo_checksum, photo_bytes, status, slip_number,
         idempotency_key, reviewed_by, reviewed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::fuel_type, $4::numeric, $5::numeric, $6, $6,
         $7, $8::char(64), $9, $10::slip_status, $11,
         $12::uuid, $13::uuid, $14
       )`,
      [
        driverId,
        vehicleId,
        slip.fuelType,
        slip.amount,
        slip.litres,
        slip.slipAt,
        slip.photoKey,
        slip.photoChecksum,
        slip.photoBytes,
        slip.status,
        slip.slipNumber,
        slip.idempotencyKey,
        reviewedBy,
        reviewedAt,
      ],
    );
  }
}

/**
 * WHY: finance records the Engen balance. The amount is a decimal string and the
 * effective date is the Johannesburg calendar day, so a UTC midnight does not
 * shift the credit onto the wrong morning.
 */
async function insertCredits(
  client: PoolClient,
  plan: DevPlan,
  ids: Map<string, string>,
): Promise<void> {
  const finance = plan.users.find((user) => user.role === 'finance');
  const enteredBy = finance ? ids.get(finance.email) : undefined;
  if (!enteredBy) {
    throw new Error('Finance user is missing.');
  }
  for (const credit of plan.credits) {
    await client.query(
      `INSERT INTO engen_credit (entered_by, type, amount, effective_from, note)
       VALUES ($1::uuid, $2::credit_type, $3::numeric, $4::date, $5)`,
      [enteredBy, credit.type, credit.amount, credit.effectiveFrom, credit.note],
    );
  }
}

/**
 * WHY: one hash is enough for a shared dev password. Hashing every user would spend
 * Argon2 fifteen times and still be the same secret. must_change_password is false so
 * the printed password keeps working before the change-password screen exists.
 * A second run stops instead of adding another 300 slips.
 */
export async function seedDev(pool: Pool, now: Date = new Date()): Promise<DevSeedResult> {
  assertSeedAllowed(process.env.NODE_ENV);
  const plan = buildDevPlan(now);
  const passwordHash = await hashPassword(plan.password);
  return withSeedTransaction(pool, async (client) => {
    if (await alreadySeeded(client)) {
      throw new SeedExistsError('Dev seed is already loaded. Leave the existing rows in place.');
    }
    const ids = await insertUsers(client, plan, passwordHash);
    const vehicleIds = await insertVehicles(client, plan);
    await insertSlips(client, plan, ids, vehicleIds);
    await insertCredits(client, plan, ids);
    return {
      password: plan.password,
      logins: plan.users.map((user) => ({ email: user.email, role: user.role })),
    };
  });
}

/**
 * WHY: this is the npm command. Production is refused before .env is read, and the
 * login list is printed only after the rows commit. A database failure is reduced
 * to its code so a statement that contains the password hash is not printed.
 */
async function main(): Promise<void> {
  try {
    assertSeedAllowed(process.env.NODE_ENV);
    loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../.env') });
    assertSeedAllowed(process.env.NODE_ENV);
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new SeedConfigError();
    }
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    try {
      const seeded = await seedDev(pool);
      process.stdout.write(formatDevSeedOutput(seeded.logins, seeded.password));
    } finally {
      await pool.end();
    }
  } catch (error) {
    console.error(seedFailureText(error));
    process.exit(1);
  }
}

if (isDirectRun('seed-dev.ts')) {
  await main();
}
