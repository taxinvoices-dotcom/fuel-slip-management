import type { FuelType, SlipStatus } from '@fsms/shared';
import type { Pool, PoolClient } from 'pg';
import { auditRequestFromTrail, record } from '../audit/record.ts';
import type { AuditTrail } from '../auth/account.ts';

const PAGE_SIZE = 20;

const SLIP_COLUMNS = `id,
       amount::text AS amount,
       fuel_type,
       status::text AS status,
       uploaded_at,
       business_date::text AS business_date,
       photo_key,
       driver_id,
       idempotency_key::text AS idempotency_key`;

export type StoredSlip = {
  id: string;
  amount: string;
  fuelType: FuelType;
  status: SlipStatus;
  uploadedAt: Date;
  businessDate: string;
  photoKey: string;
  driverId: string;
  idempotencyKey: string;
};

export type PublicSlip = {
  id: string;
  amount: string;
  fuelType: FuelType;
  status: SlipStatus;
  uploadedAt: string;
  businessDate: string;
};

type SlipRow = {
  id: string;
  amount: string;
  fuel_type: string;
  status: string;
  uploaded_at: Date | string;
  business_date: string;
  photo_key: string;
  driver_id: string;
  idempotency_key: string;
};

type ListRow = {
  id: string;
  amount: string;
  fuel_type: string;
  status: string;
  uploaded_at: Date | string;
  uploaded_at_text: string;
  business_date: string;
  vehicle_registration: string | null;
};

type DetailRow = {
  id: string;
  driver_id: string;
  amount: string;
  fuel_type: string;
  status: string;
  uploaded_at: Date | string;
  business_date: string;
  vehicle_registration: string | null;
  notes: string | null;
};

export type OwnSlip = PublicSlip & {
  vehicleRegistration: string | null;
};

export type DriverSlipDetail = OwnSlip & {
  notes: string | null;
};

export type SlipPage = {
  slips: PublicSlip[];
  nextCursor: string | null;
};

export type SlipCursor = {
  at: string;
  id: string;
};

function asFuel(value: string): FuelType {
  if (value === 'petrol' || value === 'diesel') {
    return value;
  }
  throw new Error('Unexpected fuel type.');
}

function asStatus(value: string): SlipStatus {
  if (value === 'submitted' || value === 'verified' || value === 'queried') {
    return value;
  }
  throw new Error('Unexpected slip status.');
}

function asInstant(value: Date | string): Date {
  if (value instanceof Date) {
    return value;
  }
  return new Date(value);
}

function mapStored(row: SlipRow): StoredSlip {
  return {
    id: row.id,
    amount: row.amount,
    fuelType: asFuel(row.fuel_type),
    status: asStatus(row.status),
    uploadedAt: asInstant(row.uploaded_at),
    businessDate: row.business_date,
    photoKey: row.photo_key,
    driverId: row.driver_id,
    idempotencyKey: row.idempotency_key,
  };
}

/**
 * WHY: the storage key stays on the server. A response that included it would hand the
 * object name to the phone, and a later bug could turn that name into a public address.
 * The six fields are the ones the driver and finance are allowed to see from this route.
 */
export function toPublicSlip(slip: {
  id: string;
  amount: string;
  fuelType: FuelType;
  status: SlipStatus;
  uploadedAt: Date;
  businessDate: string;
}): PublicSlip {
  return {
    id: slip.id,
    amount: slip.amount,
    fuelType: slip.fuelType,
    status: slip.status,
    uploadedAt: slip.uploadedAt.toISOString(),
    businessDate: slip.businessDate,
  };
}

async function oneSlip(
  db: Pool | PoolClient,
  text: string,
  params: readonly unknown[],
): Promise<StoredSlip | undefined> {
  const result = await db.query<SlipRow>(text, [...params]);
  const row = result.rows[0];
  return row === undefined ? undefined : mapStored(row);
}

/**
 * WHY: a dropped response is retried with the same key. Reading the existing row first
 * returns that slip instead of inserting a second purchase for one fill-up.
 */
export function findSlipByIdempotency(
  db: Pool | PoolClient,
  driverId: string,
  idempotencyKey: string,
): Promise<StoredSlip | undefined> {
  return oneSlip(
    db,
    `SELECT ${SLIP_COLUMNS}
     FROM fuel_slips
     WHERE driver_id = $1 AND idempotency_key = $2`,
    [driverId, idempotencyKey],
  );
}

/**
 * WHY: the same bytes within 30 days are the same piece of paper photographed again.
 * The oldest row is the one the phone should show. A newer match would hide the original.
 */
/**
 * WHY: the upload check and the explain script look up the same photo checksum.
 * A shorter statement in the script would hide a sequential scan of this lookup.
 */
export const checksumDuplicateSql = `SELECT ${SLIP_COLUMNS}
     FROM fuel_slips
     WHERE driver_id = $1
       AND photo_checksum = $2
       AND uploaded_at >= now() - interval '30 days'
     ORDER BY uploaded_at ASC, id ASC
     LIMIT 1`;

export function findChecksumDuplicate(
  db: Pool,
  driverId: string,
  checksum: string,
): Promise<StoredSlip | undefined> {
  return oneSlip(db, checksumDuplicateSql, [driverId, checksum]);
}

/**
 * WHY: a second slip for the same vehicle, amount, and South African day inside 24 hours
 * is usually the same purchase sent twice. The vehicle is compared only when this upload
 * names one. Without that guard, two bakkies filled for the same amount would be blocked.
 */
/**
 * WHY: the upload check and the explain script compare the same driver, day, and amount.
 * The vehicle stays optional in both, or two bakkies with one amount would be blocked.
 */
export const amountDuplicateSql = `SELECT ${SLIP_COLUMNS}
     FROM fuel_slips
     WHERE driver_id = $1
       AND amount = $2::numeric
       AND business_date = (now() AT TIME ZONE 'Africa/Johannesburg')::date
       AND uploaded_at >= now() - interval '24 hours'
       AND ($3::uuid IS NULL OR vehicle_id = $3)
     ORDER BY uploaded_at ASC, id ASC
     LIMIT 1`;

export function findAmountDuplicate(
  db: Pool,
  driverId: string,
  amount: string,
  vehicleId: string | null,
): Promise<StoredSlip | undefined> {
  return oneSlip(db, amountDuplicateSql, [driverId, amount, vehicleId]);
}

/**
 * WHY: an unknown vehicle id fails the foreign key only after the photo is stored.
 * Checking it here lets the driver fix the plate before that upload, instead of a 500.
 * An inactive vehicle is still accepted: the slip in the driver's hand may be for a plate
 * that was taken off the active list after the fill-up.
 */
export async function vehicleExists(db: Pool, vehicleId: string): Promise<boolean> {
  const result = await db.query<{ id: string }>(`SELECT id FROM vehicles WHERE id = $1`, [
    vehicleId,
  ]);
  return result.rows[0] !== undefined;
}

export type NewSlip = {
  driverId: string;
  vehicleId: string | null;
  fuelType: FuelType;
  amount: string;
  litres: string | null;
  slipNumber: string | null;
  at: Date;
  photoKey: string;
  checksum: string;
  bytes: number;
  idempotencyKey: string;
  trail: AuditTrail;
};

/**
 * WHY: the slip, the history row, and the outbox row commit together. A crash between them
 * would leave a purchase with no history or an email for a slip that rolled back. The audit
 * payload is the public fields only, so the log does not keep the object key or the photo.
 */
export async function insertSlipBundle(client: PoolClient, slip: NewSlip): Promise<StoredSlip> {
  const inserted = await client.query<SlipRow>(
    `INSERT INTO fuel_slips (
       driver_id, vehicle_id, fuel_type, amount, litres, slip_number,
       slip_at, uploaded_at, photo_key, photo_checksum, photo_bytes, idempotency_key
     )
     VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6, $7, $7, $8, $9, $10, $11)
     RETURNING ${SLIP_COLUMNS}`,
    [
      slip.driverId,
      slip.vehicleId,
      slip.fuelType,
      slip.amount,
      slip.litres,
      slip.slipNumber,
      slip.at,
      slip.photoKey,
      slip.checksum,
      slip.bytes,
      slip.idempotencyKey,
    ],
  );
  const row = inserted.rows[0];
  if (row === undefined) {
    throw new Error('Slip insert returned no row.');
  }
  const stored = mapStored(row);
  const after = toPublicSlip(stored);
  await record(client, {
    actor: { id: slip.driverId, role: 'driver' },
    action: 'slip_created',
    entityType: 'fuel_slip',
    entityId: stored.id,
    after,
    req: auditRequestFromTrail(slip.trail),
  });
  await client.query(
    `INSERT INTO notification_outbox (kind, payload)
     VALUES ('slip_uploaded', $1::jsonb)`,
    [JSON.stringify({ slipId: stored.id })],
  );
  return stored;
}

/**
 * WHY: the page is newest first and the cursor is the last row's time and id. Twenty is
 * enough for a phone and small enough to answer on a weak connection. The driver id is a
 * parameter from the session, never from the query string.
 */
/**
 * WHY: the phone list and the explain script page the same way. Twenty-one rows is one
 * page plus the lookahead, and the driver id is a bound parameter in both.
 */
export const ownSlipListSql = `SELECT s.id,
            s.amount::text AS amount,
            s.fuel_type,
            s.status::text AS status,
            s.uploaded_at,
            s.uploaded_at::text AS uploaded_at_text,
            s.business_date::text AS business_date,
            v.registration AS vehicle_registration
     FROM fuel_slips AS s
     LEFT JOIN vehicles AS v ON v.id = s.vehicle_id
     WHERE s.driver_id = $1
       AND (
         $2::timestamptz IS NULL
         OR s.uploaded_at < $2::timestamptz
         OR (s.uploaded_at = $2::timestamptz AND s.id < $3::uuid)
       )
     ORDER BY s.uploaded_at DESC, s.id DESC
     LIMIT $4`;

export const OWN_SLIP_PAGE_SIZE = PAGE_SIZE;

export async function listOwnSlips(
  db: Pool,
  driverId: string,
  cursor: SlipCursor | null,
): Promise<{ slips: OwnSlip[]; last: { at: string; id: string } | null; hasMore: boolean }> {
  const result = await db.query<ListRow>(ownSlipListSql, [
    driverId,
    cursor?.at ?? null,
    cursor?.id ?? null,
    PAGE_SIZE + 1,
  ]);
  const hasMore = result.rows.length > PAGE_SIZE;
  const page = hasMore ? result.rows.slice(0, PAGE_SIZE) : result.rows;
  const slips = page.map((row) => ({
    ...toPublicSlip({
      id: row.id,
      amount: row.amount,
      fuelType: asFuel(row.fuel_type),
      status: asStatus(row.status),
      uploadedAt: asInstant(row.uploaded_at),
      businessDate: row.business_date,
    }),
    vehicleRegistration: row.vehicle_registration,
  }));
  const tail = page.at(-1);
  return {
    slips,
    hasMore,
    last: tail === undefined ? null : { at: tail.uploaded_at_text, id: tail.id },
  };
}

/**
 * WHY: the read does not select the object key. Ownership is decided from driver_id, and
 * that column is not part of the JSON the handler returns.
 */
/**
 * WHY: the driver list shows the plate, and the detail shows the finance note. The object
 * key stays out of this read so a JSON response cannot leak the storage path.
 */
export async function findSlipForRead(
  db: Pool,
  id: string,
): Promise<
  | {
      id: string;
      driverId: string;
      amount: string;
      fuelType: FuelType;
      status: SlipStatus;
      uploadedAt: Date;
      businessDate: string;
      vehicleRegistration: string | null;
      notes: string | null;
    }
  | undefined
> {
  const result = await db.query<DetailRow>(
    `SELECT s.id,
            s.driver_id,
            s.amount::text AS amount,
            s.fuel_type,
            s.status::text AS status,
            s.uploaded_at,
            s.business_date::text AS business_date,
            v.registration AS vehicle_registration,
            s.notes
     FROM fuel_slips AS s
     LEFT JOIN vehicles AS v ON v.id = s.vehicle_id
     WHERE s.id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    driverId: row.driver_id,
    amount: row.amount,
    fuelType: asFuel(row.fuel_type),
    status: asStatus(row.status),
    uploadedAt: asInstant(row.uploaded_at),
    businessDate: row.business_date,
    vehicleRegistration: row.vehicle_registration,
    notes: row.notes,
  };
}

export function toDriverSlip(slip: {
  id: string;
  amount: string;
  fuelType: FuelType;
  status: SlipStatus;
  uploadedAt: Date;
  businessDate: string;
  vehicleRegistration: string | null;
  notes: string | null;
}): DriverSlipDetail {
  return {
    ...toPublicSlip(slip),
    vehicleRegistration: slip.vehicleRegistration,
    notes: slip.notes,
  };
}

/**
 * WHY: the signed link needs the object key, and that key must stay on the server.
 * Matching the driver id here returns nothing for another person's slip, so the
 * caller can answer 404 without saying the slip exists.
 */
export async function findOwnedPhotoKey(
  db: Pool,
  slipId: string,
  driverId: string,
): Promise<string | undefined> {
  const result = await db.query<{ photo_key: string }>(
    `SELECT photo_key
     FROM fuel_slips
     WHERE id = $1 AND driver_id = $2`,
    [slipId, driverId],
  );
  return result.rows[0]?.photo_key;
}
