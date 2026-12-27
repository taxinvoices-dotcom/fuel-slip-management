import type { FuelType, SlipStatus } from '@fsms/shared';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../lib/errors.ts';
import type { AuditAction } from '../audit/actions.ts';
import { record, type AuditRequest } from '../audit/record.ts';

const PAGE_SIZE = 50;

export const FINANCE_SLIP_PAGE_SIZE = PAGE_SIZE;
const MONEY = 'FM999999999990.00';

export type SlipFilters = {
  from?: string;
  to?: string;
  driverId?: string;
  vehicleId?: string;
  fuelType?: FuelType;
  status?: SlipStatus;
  amountExact?: string;
  amountMin?: string;
  amountMax?: string;
  slipNumber?: string;
  includeVoided: boolean;
};

export type FinanceSlip = {
  id: string;
  amount: string;
  fuelType: FuelType;
  status: SlipStatus;
  businessDate: string;
  uploadedAt: string;
  slipAt: string;
  driverId: string;
  driverName: string;
  vehicleId: string | null;
  vehicleRegistration: string | null;
  litres: string | null;
  slipNumber: string | null;
  notes: string | null;
  voidedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  version: number;
};

export type SlipPage = {
  slips: FinanceSlip[];
  nextCursor: string | null;
};

export type FilteredTotal = {
  amount: string;
  count: number;
};

type SlipRow = {
  id: string;
  amount: string;
  fuel_type: string;
  status: string;
  business_date: string;
  uploaded_at: Date;
  slip_at: Date;
  driver_id: string;
  driver_name: string;
  vehicle_id: string | null;
  vehicle_registration: string | null;
  litres: string | null;
  slip_number: string | null;
  notes: string | null;
  voided_at: Date | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  version: number;
  photo_key?: string;
};

const SLIP_SELECT = `
  SELECT s.id,
         trim(to_char(s.amount, '${MONEY}')) AS amount,
         s.fuel_type,
         s.status::text AS status,
         s.business_date::text AS business_date,
         s.uploaded_at,
         s.slip_at,
         s.driver_id,
         driver.name AS driver_name,
         s.vehicle_id,
         vehicle.registration AS vehicle_registration,
         CASE WHEN s.litres IS NULL THEN NULL ELSE trim(to_char(s.litres, 'FM999990.00')) END AS litres,
         s.slip_number,
         s.notes,
         s.voided_at,
         s.reviewed_by,
         s.reviewed_at,
         s.version
`;

const SLIP_FROM = `
  FROM fuel_slips AS s
  JOIN users AS driver ON driver.id = s.driver_id
  LEFT JOIN vehicles AS vehicle ON vehicle.id = s.vehicle_id
`;

export class StaleVersionError extends Error {
  readonly slip: FinanceSlip;

  constructor(slip: FinanceSlip) {
    super('stale version');
    this.name = 'StaleVersionError';
    this.slip = slip;
  }
}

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

function mapSlip(row: SlipRow): FinanceSlip {
  return {
    id: row.id,
    amount: row.amount,
    fuelType: asFuel(row.fuel_type),
    status: asStatus(row.status),
    businessDate: row.business_date,
    uploadedAt: row.uploaded_at.toISOString(),
    slipAt: row.slip_at.toISOString(),
    driverId: row.driver_id,
    driverName: row.driver_name,
    vehicleId: row.vehicle_id,
    vehicleRegistration: row.vehicle_registration,
    litres: row.litres,
    slipNumber: row.slip_number,
    notes: row.notes,
    voidedAt: row.voided_at === null ? null : row.voided_at.toISOString(),
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at === null ? null : row.reviewed_at.toISOString(),
    version: row.version,
  };
}

/**
 * WHY: the audit row is the before and after a person can read. The photo key is a storage
 * path, not a field finance edited, so it is left out. A copy of the log is then not a map of the bucket.
 */
export function slipAuditView(slip: FinanceSlip): Record<string, unknown> {
  return {
    amount: slip.amount,
    fuelType: slip.fuelType,
    status: slip.status,
    businessDate: slip.businessDate,
    uploadedAt: slip.uploadedAt,
    slipAt: slip.slipAt,
    driverId: slip.driverId,
    vehicleId: slip.vehicleId,
    litres: slip.litres,
    slipNumber: slip.slipNumber,
    notes: slip.notes,
    voidedAt: slip.voidedAt,
    version: slip.version,
  };
}

export function encodeFinanceCursor(uploadedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ at: uploadedAt, id }), 'utf8').toString('base64url');
}

export function decodeFinanceCursor(token: string): { at: string; id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  const at = (parsed as { at?: unknown }).at;
  const id = (parsed as { id?: unknown }).id;
  if (typeof at !== 'string' || at.length === 0 || at.length > 80 || typeof id !== 'string') {
    throw new AppError('VALIDATION', 400, 'The page cursor is not valid.');
  }
  return { at, id };
}

/**
 * WHY: search, the filtered total, and the export have to keep or drop the same rows.
 * One clause builder is that list. A second copy would let a voided slip leave the screen and stay in the file.
 * The parameters are bound. Nothing from the query string is concatenated as SQL.
 */
export function slipWhere(filters: SlipFilters, params: unknown[]): string {
  const clauses: string[] = [];
  const add = (columnSql: string, value: unknown): void => {
    params.push(value);
    clauses.push(columnSql.replace('?', `$${params.length}`));
  };
  if (filters.from !== undefined) {
    add('s.business_date >= ?::date', filters.from);
  }
  if (filters.to !== undefined) {
    add('s.business_date <= ?::date', filters.to);
  }
  if (filters.driverId !== undefined) {
    add('s.driver_id = ?::uuid', filters.driverId);
  }
  if (filters.vehicleId !== undefined) {
    add('s.vehicle_id = ?::uuid', filters.vehicleId);
  }
  if (filters.fuelType !== undefined) {
    add('s.fuel_type = ?::fuel_type', filters.fuelType);
  }
  if (filters.status !== undefined) {
    add('s.status = ?::slip_status', filters.status);
  }
  if (filters.amountExact !== undefined) {
    add('s.amount = ?::numeric', filters.amountExact);
  }
  if (filters.amountMin !== undefined) {
    add('s.amount >= ?::numeric', filters.amountMin);
  }
  if (filters.amountMax !== undefined) {
    add('s.amount <= ?::numeric', filters.amountMax);
  }
  if (filters.slipNumber !== undefined) {
    add('s.slip_number = ?', filters.slipNumber);
  }
  if (!filters.includeVoided) {
    clauses.push('s.voided_at IS NULL');
  }
  return clauses.length === 0 ? 'TRUE' : clauses.join(' AND ');
}

/**
 * WHY: the search handler and the explain script must share this statement.
 * A second copy would let a plan check pass on a query finance does not run.
 */
export function financeSearchSql(where: string, limitPlaceholder: string): string {
  return `${SLIP_SELECT}
     ${SLIP_FROM}
     WHERE ${where}
     ORDER BY s.uploaded_at DESC, s.id DESC
     LIMIT ${limitPlaceholder}`;
}

/**
 * WHY: the page is the newest 50 slips that match, read from fuel_slips_latest_idx
 * (uploaded_at, id). A count of the whole table would scan every slip on every page.
 * The caller asks for the filtered total in a second statement only when they need it.
 */
export async function searchSlips(
  pool: Pool,
  filters: SlipFilters,
  cursor: { at: string; id: string } | null,
): Promise<SlipPage> {
  const params: unknown[] = [];
  const where = slipWhere(filters, params);
  let cursorSql = '';
  if (cursor) {
    params.push(cursor.at, cursor.id);
    const at = params.length - 1;
    const id = params.length;
    cursorSql = ` AND (s.uploaded_at, s.id) < ($${at}::timestamptz, $${id}::uuid)`;
  }
  params.push(PAGE_SIZE + 1);
  const result = await pool.query<SlipRow>(
    financeSearchSql(`${where}${cursorSql}`, `$${params.length}`),
    params,
  );
  const hasMore = result.rows.length > PAGE_SIZE;
  const rows = hasMore ? result.rows.slice(0, PAGE_SIZE) : result.rows;
  const slips = rows.map(mapSlip);
  const last = slips.at(-1);
  return {
    slips,
    nextCursor: hasMore && last ? encodeFinanceCursor(last.uploadedAt, last.id) : null,
  };
}

/**
 * WHY: the total is a second statement on the same filters, not a count of every slip in the table.
 * The page query stays a short index read. Finance asks for this only when the screen shows a figure.
 * The joins to users and vehicles are left off: every filter is a fuel_slips column, and joining
 * 500,000 slips to those tables pushed the unfiltered total past the 5 second statement timeout.
 */
export async function readFilteredTotal(pool: Pool, filters: SlipFilters): Promise<FilteredTotal> {
  const params: unknown[] = [];
  const where = slipWhere(filters, params);
  const result = await pool.query<{ amount: string; count: number }>(
    `SELECT trim(to_char(coalesce(sum(s.amount), 0), '${MONEY}')) AS amount,
            count(s.id)::int AS count
     FROM fuel_slips AS s
     WHERE ${where}`,
    params,
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error('Filtered total returned no row.');
  }
  return { amount: row.amount, count: Number(row.count) };
}

export async function readFinanceSlip(
  pool: Pool,
  id: string,
): Promise<(FinanceSlip & { photoKey: string }) | null> {
  const result = await pool.query<SlipRow & { photo_key: string }>(
    `${SLIP_SELECT},
            s.photo_key
     ${SLIP_FROM}
     WHERE s.id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return { ...mapSlip(row), photoKey: row.photo_key };
}

async function lockSlip(
  client: PoolClient,
  id: string,
): Promise<(FinanceSlip & { photoKey: string }) | null> {
  const result = await client.query<SlipRow & { photo_key: string }>(
    `${SLIP_SELECT},
            s.photo_key
     ${SLIP_FROM}
     WHERE s.id = $1
     FOR UPDATE OF s`,
    [id],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return { ...mapSlip(row), photoKey: row.photo_key };
}

export type SlipPatch = {
  amount?: string;
  fuelType?: FuelType;
  vehicleId?: string | null;
  litres?: string | null;
  slipNumber?: string | null;
  slipAt?: string;
};

/**
 * WHY: the row is locked, then the version is compared, then one update writes the new version.
 * Two finance users can open the same slip. The second save must fail with the slip as it is now,
 * instead of writing over the first correction. The photo columns are not in the SET list.
 * Changing the photo would replace the evidence the correction is judged against.
 */
export async function correctSlip(
  client: PoolClient,
  id: string,
  expectedVersion: number,
  patch: SlipPatch,
): Promise<{ before: FinanceSlip; after: FinanceSlip }> {
  const current = await lockSlip(client, id);
  if (!current) {
    throw new AppError('NOT_FOUND', 404, 'That slip was not found.');
  }
  if (current.version !== expectedVersion) {
    throw new StaleVersionError(current);
  }
  if (current.voidedAt !== null) {
    throw new AppError('ALREADY_VOIDED', 409, 'That slip is voided.');
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (sql: string, value: unknown): void => {
    params.push(value);
    sets.push(sql.replace('?', `$${params.length}`));
  };
  if (patch.amount !== undefined) {
    set('amount = ?::numeric', patch.amount);
  }
  if (patch.fuelType !== undefined) {
    set('fuel_type = ?::fuel_type', patch.fuelType);
  }
  if (patch.vehicleId !== undefined) {
    set('vehicle_id = ?::uuid', patch.vehicleId);
  }
  if (patch.litres !== undefined) {
    set('litres = ?::numeric', patch.litres);
  }
  if (patch.slipNumber !== undefined) {
    set('slip_number = ?', patch.slipNumber);
  }
  if (patch.slipAt !== undefined) {
    set('slip_at = ?::timestamptz', patch.slipAt);
  }
  sets.push('version = version + 1');
  params.push(id, expectedVersion);
  const updated = await client.query<SlipRow & { photo_key: string }>(
    `UPDATE fuel_slips AS s
     SET ${sets.join(', ')}
     WHERE s.id = $${params.length - 1}::uuid
       AND s.version = $${params.length}
     RETURNING ${slipReturning()}`,
    params,
  );
  const row = updated.rows[0];
  if (!row || row.photo_key !== current.photoKey) {
    throw new StaleVersionError(current);
  }
  const { photoKey: _photoKey, ...before } = current;
  return { before, after: mapSlip(row) };
}

function slipReturning(): string {
  return `s.id,
          trim(to_char(s.amount, '${MONEY}')) AS amount,
          s.fuel_type,
          s.status::text AS status,
          s.business_date::text AS business_date,
          s.uploaded_at,
          s.slip_at,
          s.driver_id,
          (SELECT name FROM users WHERE id = s.driver_id) AS driver_name,
          s.vehicle_id,
          (SELECT registration FROM vehicles WHERE id = s.vehicle_id) AS vehicle_registration,
          CASE WHEN s.litres IS NULL THEN NULL ELSE trim(to_char(s.litres, 'FM999990.00')) END AS litres,
          s.slip_number,
          s.notes,
          s.voided_at,
          s.reviewed_by,
          s.reviewed_at,
          s.version,
          s.photo_key`;
}

/**
 * WHY: verified and queried are a decision, so the reviewer and the time are stored with the status.
 * The version moves as well. A correction that started from the old screen then conflicts instead of
 * ignoring the decision. A voided slip stays voided.
 */
export async function reviewSlip(
  client: PoolClient,
  id: string,
  expectedVersion: number,
  status: 'verified' | 'queried',
  note: string | null,
  reviewerId: string,
): Promise<{ before: FinanceSlip; after: FinanceSlip }> {
  const current = await lockSlip(client, id);
  if (!current) {
    throw new AppError('NOT_FOUND', 404, 'That slip was not found.');
  }
  if (current.version !== expectedVersion) {
    throw new StaleVersionError(current);
  }
  if (current.voidedAt !== null) {
    throw new AppError('ALREADY_VOIDED', 409, 'That slip is voided.');
  }
  const updated = await client.query<SlipRow>(
    `UPDATE fuel_slips AS s
     SET status = $2::slip_status,
         notes = COALESCE($3, s.notes),
         reviewed_by = $4,
         reviewed_at = now(),
         version = version + 1
     WHERE s.id = $1
       AND s.version = $5
     RETURNING ${slipReturning()}`,
    [id, status, note, reviewerId, expectedVersion],
  );
  const row = updated.rows[0];
  if (!row) {
    throw new StaleVersionError(current);
  }
  const { photoKey: _photoKey, ...before } = current;
  return { before, after: mapSlip(row) };
}

/**
 * WHY: voided_at removes the slip from every total that already filters on that column.
 * The row stays, and the version moves, so a correction in flight cannot revive it.
 * There is no delete. A deleted row would also delete the audit trail's subject.
 */
export async function voidSlip(
  client: PoolClient,
  id: string,
  expectedVersion: number,
): Promise<{ before: FinanceSlip; after: FinanceSlip }> {
  const current = await lockSlip(client, id);
  if (!current) {
    throw new AppError('NOT_FOUND', 404, 'That slip was not found.');
  }
  if (current.version !== expectedVersion) {
    throw new StaleVersionError(current);
  }
  if (current.voidedAt !== null) {
    throw new AppError('ALREADY_VOIDED', 409, 'That slip is already voided.');
  }
  const updated = await client.query<SlipRow>(
    `UPDATE fuel_slips AS s
     SET voided_at = now(),
         version = version + 1
     WHERE s.id = $1
       AND s.version = $2
       AND s.voided_at IS NULL
     RETURNING ${slipReturning()}`,
    [id, expectedVersion],
  );
  const row = updated.rows[0];
  if (!row) {
    throw new StaleVersionError(current);
  }
  const { photoKey: _photoKey, ...before } = current;
  return { before, after: mapSlip(row) };
}

export async function writeSlipAudit(
  client: PoolClient,
  event: {
    actorId: string;
    actorRole: string;
    action: AuditAction;
    entityId: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    reason: string | null;
    ip: string | null;
    userAgent: string | null;
    requestId: string;
  },
): Promise<void> {
  const req: AuditRequest = {
    ip: event.ip ?? undefined,
    id: event.requestId,
    get(name: string) {
      return name.toLowerCase() === 'user-agent' ? (event.userAgent ?? undefined) : undefined;
    },
  };
  await record(client, {
    actor: { id: event.actorId, role: event.actorRole },
    action: event.action,
    entityType: 'fuel_slip',
    entityId: event.entityId,
    before: event.before,
    after: event.after,
    reason: event.reason,
    req,
  });
}

export type SlipHistoryEvent = {
  at: string;
  actorName: string | null;
  actorRole: string | null;
  action: string;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

/**
 * WHY: finance needs who changed a slip, what changed, and why. The company audit list is
 * admin-only, and it leaves before and after off the response. This read is one slip, and it
 * keeps view events out so a photo open does not hide the correction. Emails and addresses stay off.
 */
export async function readSlipHistory(db: Pool, slipId: string): Promise<SlipHistoryEvent[]> {
  const result = await db.query<{
    at: Date;
    actor_name: string | null;
    actor_role: string | null;
    action: string;
    reason: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }>(
    `SELECT a.at,
            actor.name AS actor_name,
            a.actor_role,
            a.action,
            a.reason,
            a.before,
            a.after
     FROM audit_log AS a
     LEFT JOIN users AS actor ON actor.id = a.actor_id
     WHERE a.entity_type = 'fuel_slip'
       AND a.entity_id = $1
       AND a.action IN ('slip_status_changed', 'slip_corrected', 'slip_voided')
     ORDER BY a.at DESC, a.id DESC
     LIMIT 50`,
    [slipId],
  );
  return result.rows.map((row) => ({
    at: row.at.toISOString(),
    actorName: row.actor_name,
    actorRole: row.actor_role,
    action: row.action,
    reason: row.reason,
    before: row.before,
    after: row.after,
  }));
}
