import type { UserRole } from '@fsms/shared';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { withTransaction } from '../../db/tx.ts';
import type { AuditTrail } from '../auth/account.ts';
import { writeChangeAudit, type AuditSnapshot } from './audit.ts';
import { canonicalRegistration, registrationIsValid } from './rules.ts';

export type ManagedVehicle = {
  id: string;
  registration: string;
  description: string | null;
  isActive: boolean;
};

export type VehiclePage = {
  vehicles: ManagedVehicle[];
  nextCursor: string | null;
};

export type ActiveVehiclePage = {
  vehicles: { id: string; registration: string }[];
  nextCursor: string | null;
};

export type VehicleConflict = {
  status: 409 | 400;
  code: 'REGISTRATION_TAKEN' | 'REGISTRATION_INVALID';
  message: string;
};

const invalidRegistration: VehicleConflict = {
  status: 400,
  code: 'REGISTRATION_INVALID',
  message: 'Registration is not valid.',
};

const takenRegistration: VehicleConflict = {
  status: 409,
  code: 'REGISTRATION_TAKEN',
  message: 'A vehicle with that registration already exists.',
};

type Actor = { id: string; role: UserRole };

function mapVehicle(row: QueryResultRow): ManagedVehicle & { createdAt: Date } {
  const id = row['id'];
  const registration = row['registration'];
  const createdAt = row['created_at'];
  if (typeof id !== 'string' || typeof registration !== 'string' || !(createdAt instanceof Date)) {
    throw new Error('vehicle row is incomplete');
  }
  const description = row['description'];
  return {
    id,
    registration,
    description: typeof description === 'string' ? description : null,
    isActive: row['is_active'] === true,
    createdAt,
  };
}

function snapshot(vehicle: ManagedVehicle): AuditSnapshot {
  return {
    registration: vehicle.registration,
    description: vehicle.description,
    isActive: vehicle.isActive,
  };
}

function isUniqueRegistration(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string; constraint?: string }).code === '23505'
  );
}

/**
 * WHY: the admin list is newest first. The cursor is a vehicle id, and the next page starts
 * strictly before that row's own timestamp, so a vehicle added during paging is not skipped
 * or repeated the way an offset page would.
 */
export async function listVehicles(
  db: Pool,
  input: { limit: number; cursorId: string | null },
): Promise<VehiclePage> {
  const result = await db.query<QueryResultRow>(
    `SELECT id, registration, description, is_active, created_at
     FROM vehicles
     WHERE $1::uuid IS NULL
        OR (created_at, id) < (SELECT created_at, id FROM vehicles WHERE id = $1)
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [input.cursorId, input.limit + 1],
  );
  const records = result.rows.map(mapVehicle);
  const hasMore = records.length > input.limit;
  const page = hasMore ? records.slice(0, input.limit) : records;
  const last = page.at(-1);
  return {
    vehicles: page.map(({ createdAt: _createdAt, ...vehicle }) => vehicle),
    nextCursor: hasMore && last ? last.id : null,
  };
}

/**
 * WHY: the submit form needs plates, not descriptions or deactivated vehicles. The cursor
 * is the last plate already shown. Registration is unique, so the next page is every
 * active plate that sorts after it.
 */
export async function listActiveVehicles(
  db: Pool,
  input: { limit: number; afterRegistration: string | null },
): Promise<ActiveVehiclePage> {
  const result = await db.query<{ id: string; registration: string }>(
    `SELECT id, registration
     FROM vehicles
     WHERE is_active = true
       AND ($1::text IS NULL OR registration > $1)
     ORDER BY registration ASC
     LIMIT $2`,
    [input.afterRegistration, input.limit + 1],
  );
  const hasMore = result.rows.length > input.limit;
  const page = hasMore ? result.rows.slice(0, input.limit) : result.rows;
  const last = page.at(-1);
  return {
    vehicles: page.map((row) => ({ id: row.id, registration: row.registration })),
    nextCursor: hasMore && last ? last.registration : null,
  };
}

async function insertVehicle(
  client: PoolClient,
  registration: string,
  description: string | null,
): Promise<ManagedVehicle> {
  const inserted = await client.query<QueryResultRow>(
    `INSERT INTO vehicles (registration, description)
     VALUES ($1, $2)
     RETURNING id, registration, description, is_active, created_at`,
    [registration, description],
  );
  const row = inserted.rows[0];
  if (!row) {
    throw new Error('vehicle insert returned no row');
  }
  const { createdAt: _createdAt, ...vehicle } = mapVehicle(row);
  return vehicle;
}

/**
 * WHY: the plate is normalised before insert so the unique index, not a later read, is
 * what rejects "CA 123" after "ca123". The message names the plate. A database error
 * string would show the index name instead.
 */
export async function createVehicle(
  db: Pool,
  actor: Actor,
  input: { registration: string; description: string | null },
  trail: AuditTrail,
): Promise<ManagedVehicle | VehicleConflict> {
  const registration = canonicalRegistration(input.registration);
  if (!registrationIsValid(registration)) {
    return invalidRegistration;
  }
  try {
    return await withTransaction(db, async (client) => {
      const vehicle = await insertVehicle(client, registration, input.description);
      await writeChangeAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'vehicle_created',
        entityType: 'vehicle',
        entityId: vehicle.id,
        before: null,
        after: snapshot(vehicle),
        trail,
      });
      return vehicle;
    });
  } catch (error) {
    if (isUniqueRegistration(error)) {
      return takenRegistration;
    }
    throw error;
  }
}

export async function updateVehicle(
  db: Pool,
  actor: Actor,
  vehicleId: string,
  input: { registration?: string; description?: string | null },
  trail: AuditTrail,
): Promise<ManagedVehicle | VehicleConflict | 'NOT_FOUND'> {
  let registration: string | undefined;
  if (input.registration !== undefined) {
    registration = canonicalRegistration(input.registration);
    if (!registrationIsValid(registration)) {
      return invalidRegistration;
    }
  }
  try {
    return await withTransaction(db, async (client) => {
      const currentResult = await client.query<QueryResultRow>(
        `SELECT id, registration, description, is_active, created_at
         FROM vehicles WHERE id = $1 FOR UPDATE`,
        [vehicleId],
      );
      const currentRow = currentResult.rows[0];
      if (!currentRow) {
        return 'NOT_FOUND' as const;
      }
      const current = mapVehicle(currentRow);
      const updated = await client.query<QueryResultRow>(
        `UPDATE vehicles
         SET registration = $2, description = $3
         WHERE id = $1
         RETURNING id, registration, description, is_active, created_at`,
        [
          vehicleId,
          registration ?? current.registration,
          input.description === undefined ? current.description : input.description,
        ],
      );
      const row = updated.rows[0];
      if (!row) {
        return 'NOT_FOUND' as const;
      }
      const { createdAt: _createdAt, ...saved } = mapVehicle(row);
      await writeChangeAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'vehicle_updated',
        entityType: 'vehicle',
        entityId: vehicleId,
        before: snapshot(current),
        after: snapshot(saved),
        trail,
      });
      return saved;
    });
  } catch (error) {
    if (isUniqueRegistration(error)) {
      return takenRegistration;
    }
    throw error;
  }
}

/**
 * WHY: a vehicle used on a slip cannot be deleted, or those slips would lose their plate.
 * is_active false hides it from the submit form and leaves the old slips pointing at it.
 */
export async function deactivateVehicle(
  db: Pool,
  actor: Actor,
  vehicleId: string,
  trail: AuditTrail,
): Promise<'OK' | 'NOT_FOUND'> {
  return withTransaction(db, async (client) => {
    const currentResult = await client.query<QueryResultRow>(
      `SELECT id, registration, description, is_active, created_at
       FROM vehicles WHERE id = $1 FOR UPDATE`,
      [vehicleId],
    );
    const currentRow = currentResult.rows[0];
    if (!currentRow) {
      return 'NOT_FOUND';
    }
    const current = mapVehicle(currentRow);
    if (!current.isActive) {
      return 'OK';
    }
    await client.query(`UPDATE vehicles SET is_active = false WHERE id = $1`, [vehicleId]);
    await writeChangeAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'vehicle_deactivated',
      entityType: 'vehicle',
      entityId: vehicleId,
      before: snapshot(current),
      after: { ...snapshot(current), isActive: false },
      trail,
    });
    return 'OK';
  });
}
