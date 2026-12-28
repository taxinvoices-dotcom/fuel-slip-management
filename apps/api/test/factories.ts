import { randomUUID } from 'node:crypto';
import type { UserRole } from '@fsms/shared';
import type { Pool } from 'pg';

export type UserOverrides = {
  name?: string;
  email?: string;
  isActive?: boolean;
  mustChangePassword?: boolean;
};

export type VehicleOverrides = {
  registration?: string;
  description?: string | null;
  isActive?: boolean;
};

export type SlipOverrides = {
  driverId?: string;
  vehicleId?: string | null;
  fuelType?: 'petrol' | 'diesel';
  amount?: string;
  slipAt?: string;
  status?: 'submitted' | 'verified' | 'queried';
  voided?: boolean;
};

export type CreditOverrides = {
  enteredBy?: string;
  type?: 'top_up' | 'balance';
  amount?: string;
  effectiveFrom?: string;
  note?: string | null;
};

let pool: Pool | undefined;
let sequence = 0;

// WHY: factory rows only need a stored hash the login path will reject unless a test
// supplies its own password. Skipping Argon2 keeps factory setup off the native addon.
const FACTORY_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$GDPMJ0szDMNvWBH+FvlS4Q$eelYGWj8A8Em3XTQIArZgMdt6J/r0MFjat5SF2fgS8s';

/**
 * WHY: factories write through the same pool the test already opened. A second pool would
 * keep a connection after the file ends and block DROP DATABASE on the copied database.
 */
export function useFactoryPool(next: Pool): void {
  pool = next;
}

function db(): Pool {
  if (!pool) {
    throw new Error('Factories need a database. Call useFactoryPool first.');
  }
  return pool;
}

function nextLabel(): string {
  sequence += 1;
  return `${sequence}-${randomUUID().slice(0, 8)}`;
}

function requireId(id: string | undefined, label: string): string {
  if (id === undefined) {
    throw new Error(`${label} insert returned no id`);
  }
  return id;
}

/**
 * WHY: a test asks for a role and gets a usable row. Unique emails stop two files, or two
 * calls in one file, from colliding on the citext unique constraint.
 */
export async function createUser(
  role: UserRole,
  overrides: UserOverrides = {},
): Promise<{ id: string; email: string; name: string; role: UserRole }> {
  const label = nextLabel();
  const name = overrides.name ?? `Test ${role} ${label}`;
  const email = overrides.email ?? `${role}.${label}@example.com`;
  const result = await db().query<{ id: string }>(
    `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      name,
      email,
      role,
      FACTORY_PASSWORD_HASH,
      overrides.isActive ?? true,
      overrides.mustChangePassword ?? false,
    ],
  );
  return { id: requireId(result.rows[0]?.id, 'user'), email, name, role };
}

/**
 * WHY: a plate has to be unique and already canonical. The trigger uppercases and strips
 * spaces, and a repeated default plate would fail the unique constraint.
 */
export async function createVehicle(
  overrides: VehicleOverrides = {},
): Promise<{ id: string; registration: string }> {
  const registration =
    overrides.registration ?? `CA${nextLabel().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const result = await db().query<{ id: string; registration: string }>(
    `INSERT INTO vehicles (registration, description, is_active)
     VALUES ($1, $2, $3)
     RETURNING id, registration`,
    [registration, overrides.description ?? null, overrides.isActive ?? true],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('vehicle insert returned no id');
  }
  return row;
}

/**
 * WHY: a slip row needs a driver, a photo key, and an idempotency key. The factory fills
 * those so a totals or credit test can name only the amount and the time that matter.
 */
export async function createSlip(
  overrides: SlipOverrides = {},
): Promise<{ id: string; driverId: string; businessDate: string; amount: string }> {
  const driverId = overrides.driverId ?? (await createUser('driver')).id;
  const vehicleId =
    overrides.vehicleId === undefined ? (await createVehicle()).id : overrides.vehicleId;
  const amount = overrides.amount ?? '150.00';
  const slipAt = overrides.slipAt ?? '2026-12-01T10:00:00.000Z';
  const photoKey = `factory/${randomUUID()}.jpg`;
  const checksum = (randomUUID() + randomUUID()).replace(/-/g, '');
  const inserted = await db().query<{ id: string; business_date: string; amount: string }>(
    `INSERT INTO fuel_slips (
       driver_id, vehicle_id, fuel_type, amount, slip_at, photo_key, photo_checksum,
       photo_bytes, idempotency_key, status
     )
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, 1200, $8, $9)
     RETURNING id::text, business_date::text, trim(to_char(amount, 'FM999999999990.00')) AS amount`,
    [
      driverId,
      vehicleId,
      overrides.fuelType ?? 'petrol',
      amount,
      slipAt,
      photoKey,
      checksum,
      randomUUID(),
      overrides.status ?? 'submitted',
    ],
  );
  const row = inserted.rows[0];
  if (!row) {
    throw new Error('slip insert returned no row');
  }
  if (overrides.voided) {
    await db().query(`UPDATE fuel_slips SET voided_at = now() WHERE id = $1`, [row.id]);
  }
  return {
    id: row.id,
    driverId,
    businessDate: row.business_date,
    amount: row.amount,
  };
}

/**
 * WHY: credit rows need a finance user as entered_by. The factory creates that user when
 * the test does not care who typed the top-up.
 */
export async function createCredit(
  overrides: CreditOverrides = {},
): Promise<{ id: string; type: 'top_up' | 'balance'; amount: string; effectiveFrom: string }> {
  const enteredBy = overrides.enteredBy ?? (await createUser('finance')).id;
  const type = overrides.type ?? 'top_up';
  const amount = overrides.amount ?? (type === 'balance' ? '0.00' : '100.00');
  const effectiveFrom = overrides.effectiveFrom ?? '2026-12-01';
  const result = await db().query<{
    id: string;
    type: 'top_up' | 'balance';
    amount: string;
    effective_from: string;
  }>(
    `INSERT INTO engen_credit (entered_by, type, amount, effective_from, note)
     VALUES ($1, $2, $3::numeric, $4::date, $5)
     RETURNING id::text, type, trim(to_char(amount, 'FM999999999990.00')) AS amount, effective_from::text`,
    [enteredBy, type, amount, effectiveFrom, overrides.note ?? null],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('credit insert returned no row');
  }
  return {
    id: row.id,
    type: row.type,
    amount: row.amount,
    effectiveFrom: row.effective_from,
  };
}
