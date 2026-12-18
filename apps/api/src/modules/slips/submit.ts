import type { Pool, PoolClient } from 'pg';
import { AppError } from '../../lib/errors.ts';
import { withTransaction } from '../../db/tx.ts';
import type { AuditTrail } from '../auth/account.ts';
import { photoObjectKey } from '../storage/key.ts';
import { processPhoto } from '../storage/image.ts';
import type { PhotoStorage } from '../storage/s3.ts';
import { readSlipForm } from './fields.ts';
import {
  findAmountDuplicate,
  findChecksumDuplicate,
  findSlipByIdempotency,
  insertSlipBundle,
  vehicleExists,
  type StoredSlip,
} from './queries.ts';

export type SubmitResult =
  | { kind: 'created'; slip: StoredSlip }
  | { kind: 'existing'; slip: StoredSlip }
  | { kind: 'duplicate'; slip: StoredSlip };

/**
 * WHY: one function runs the upload in the required order. A retry, a duplicate, and a
 * failed insert each stop at a different step, so a photo is not stored for a slip the
 * database did not keep, and a second request cannot create a second row.
 */
export async function submitSlip(
  db: Pool,
  storage: PhotoStorage,
  input: {
    driverId: string;
    body: unknown;
    photo: Buffer | undefined;
    trail: AuditTrail;
    now?: Date;
    onInserted?: (client: PoolClient) => Promise<void>;
  },
): Promise<SubmitResult> {
  // WHY: a missing file is reported before the other fields so the driver sees one clear
  // sentence. Validating the text first would hide that the photo, which the slip requires,
  // never arrived.
  if (input.photo === undefined || input.photo.length === 0) {
    throw new AppError('MISSING_PHOTO', 400, 'Choose a photo of the slip.');
  }
  const form = readSlipForm(input.body);
  if (form.vehicleId !== null && !(await vehicleExists(db, form.vehicleId))) {
    throw new AppError('VALIDATION', 400, 'That vehicle is not on the list.');
  }

  // WHY: the same driver and idempotency key means this is a retry of a slip we already
  // kept. Returning that row with the success JSON lets the phone stop, instead of the
  // driver submitting the fill-up again.
  const existing = await findSlipByIdempotency(db, input.driverId, form.idempotencyKey);
  if (existing) {
    return { kind: 'existing', slip: existing };
  }

  // WHY: processPhoto checks the bytes, the size, and the queue. A 503 from a full queue
  // is left as that error so the phone waits and retries. A text file or an SVG is rejected
  // here, before anything is written to the bucket.
  const processed = await processPhoto(input.photo);

  // WHY: the duplicate question is asked before the object is stored. confirmDuplicate is
  // the driver's answer that this purchase is new. A match on the same idempotency key is
  // a retry that landed after the first commit, so it returns that slip instead of asking.
  if (!form.confirmDuplicate) {
    const byChecksum = await findChecksumDuplicate(db, input.driverId, processed.checksum);
    if (byChecksum) {
      if (byChecksum.idempotencyKey === form.idempotencyKey) {
        return { kind: 'existing', slip: byChecksum };
      }
      return { kind: 'duplicate', slip: byChecksum };
    }
    const byAmount = await findAmountDuplicate(db, input.driverId, form.amount, form.vehicleId);
    if (byAmount) {
      if (byAmount.idempotencyKey === form.idempotencyKey) {
        return { kind: 'existing', slip: byAmount };
      }
      return { kind: 'duplicate', slip: byAmount };
    }
  }

  const now = input.now ?? new Date();
  const photoKey = photoObjectKey(now);
  // WHY: the object is written before the transaction so the database row never points at
  // a key that was not stored. The key is a random id. It does not contain the driver's
  // name, the amount, or the phone's filename.
  await storage.putPhoto(photoKey, processed.buffer, 'image/jpeg');

  try {
    // WHY: the slip, the audit row, and the outbox row are one transaction. A unique
    // violation means another request with this key committed first. That row is returned
    // and only this request's unused object is removed, so the winner's photo stays.
    const saved = await withTransaction(db, async (client) => {
      const stored = await insertSlipBundle(client, {
        driverId: input.driverId,
        vehicleId: form.vehicleId,
        fuelType: form.fuelType,
        amount: form.amount,
        litres: form.litres,
        slipNumber: form.slipNumber,
        at: now,
        photoKey,
        checksum: processed.checksum,
        bytes: processed.bytes,
        idempotencyKey: form.idempotencyKey,
        trail: input.trail,
      });
      // WHY: a caller can force the transaction to fail after the three inserts.
      // The rows are already written in this transaction, so a later error must roll
      // them back together. Production does not pass this.
      if (input.onInserted) {
        await input.onInserted(client);
      }
      return stored;
    });
    return { kind: 'created', slip: saved };
  } catch (error) {
    if (isIdempotencyConflict(error)) {
      const winner = await findSlipByIdempotency(db, input.driverId, form.idempotencyKey);
      if (winner && winner.photoKey !== photoKey) {
        await deleteQuietly(storage, photoKey);
      }
      if (winner) {
        return { kind: 'existing', slip: winner };
      }
    }
    await deleteQuietly(storage, photoKey);
    throw error;
  }
}

function isIdempotencyConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { code?: unknown; constraint?: unknown };
  return candidate.code === '23505' && candidate.constraint === 'fuel_slips_driver_idempotency_key';
}

/**
 * WHY: removing the object is best effort. The driver still needs the slip that won, or
 * the 500 for a failed insert. A second error from the bucket must not replace that
 * answer, and the photo bytes are not written to the log.
 */
async function deleteQuietly(storage: PhotoStorage, key: string): Promise<void> {
  try {
    await storage.deletePhoto(key);
  } catch {
    return;
  }
}
