import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/tx.ts';
import { MAX_DELIVERY_ATTEMPTS, backoffMinutes } from './backoff.ts';
import { redactEmailAddresses, slipNoticeText } from './message.ts';
import type { EmailProvider } from './provider.ts';

const CLAIM_LIMIT = 10;
const ERROR_MAX = 500;

export type OutboxClaim = {
  id: string;
  kind: string;
  payload: unknown;
  attempts: number;
};

export type DeliveryDeps = {
  appOrigin: string;
  provider: EmailProvider;
  captureException?: (error: unknown) => void;
};

type SlipRow = {
  id: string;
  amount: string;
  fuel_type: string;
  slip_at: Date;
  driver_name: string;
  registration: string | null;
};

/**
 * WHY: SKIP LOCKED is what lets two workers poll at once. A row locked by the other
 * worker is skipped instead of waited on, so the same message is not sent twice and a
 * slow send does not block the other process. The filter on next_attempt_at leaves a
 * failing row in the future, so it does not stay at the front and hold up newer slips.
 */
export async function lockPending(client: PoolClient): Promise<OutboxClaim[]> {
  const result = await client.query<{
    id: string;
    kind: string;
    payload: unknown;
    attempts: number;
  }>(
    `SELECT id::text AS id, kind, payload, attempts
     FROM notification_outbox
     WHERE status = 'pending' AND next_attempt_at <= now()
     ORDER BY id
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [CLAIM_LIMIT],
  );
  return result.rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    payload: row.payload,
    attempts: row.attempts,
  }));
}

/**
 * WHY: the HTTP request only inserts the outbox row. This function is the send. It runs
 * in the worker, so a slow provider cannot hold a driver at the pump. Each row is locked
 * until this transaction commits, which is what makes a second worker skip it.
 */
export async function processOutboxOnce(db: Pool, deps: DeliveryDeps): Promise<number> {
  return withTransaction(db, async (client) => {
    const rows = await lockPending(client);
    for (const row of rows) {
      try {
        // WHY: nobody opted in is still a finished send. Leaving the row pending would
        // retry it forever, and a finance user who joins later is picked up by the next slip.
        await sendRow(client, row, deps);
        await markSent(client, row.id);
      } catch (error) {
        await markFailedAttempt(client, row, error, deps.captureException);
      }
    }
    return rows.length;
  });
}

async function sendRow(client: PoolClient, row: OutboxClaim, deps: DeliveryDeps): Promise<void> {
  if (row.kind !== 'slip_uploaded') {
    throw new Error('Unknown notification kind.');
  }
  const slipId = slipIdFrom(row.payload);
  if (slipId === undefined) {
    throw new Error('The notification has no slip id.');
  }
  const slip = await loadSlip(client, slipId);
  if (slip === undefined) {
    throw new Error('The slip for this notification is missing.');
  }
  const recipients = await loadRecipients(client);
  const notice = slipNoticeText({
    slipId: slip.id,
    driverName: slip.driver_name,
    vehicle: slip.registration,
    amount: slip.amount,
    fuelType: slip.fuel_type,
    slipAt: slip.slip_at,
    appOrigin: deps.appOrigin,
  });
  // WHY: one failure fails the whole row. A retry can send again to someone who already
  // received it. That repeat is preferred to skipping the finance users who did not.
  for (const to of recipients) {
    await deps.provider.send({ to, subject: notice.subject, text: notice.text });
  }
}

function slipIdFrom(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || !('slipId' in payload)) {
    return undefined;
  }
  const value = (payload as { slipId?: unknown }).slipId;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function loadSlip(client: PoolClient, slipId: string): Promise<SlipRow | undefined> {
  const result = await client.query<SlipRow>(
    `SELECT slips.id::text AS id,
            slips.amount::text AS amount,
            slips.fuel_type::text AS fuel_type,
            slips.slip_at,
            users.name AS driver_name,
            vehicles.registration
     FROM fuel_slips AS slips
     JOIN users ON users.id = slips.driver_id
     LEFT JOIN vehicles ON vehicles.id = slips.vehicle_id
     WHERE slips.id = $1`,
    [slipId],
  );
  return result.rows[0];
}

/**
 * WHY: the list is read at send time. A finance user added after the upload is included,
 * and one who was disabled or who turned notices off is left out. The address is used
 * only as the envelope, not in the slip text.
 */
async function loadRecipients(client: PoolClient): Promise<string[]> {
  const result = await client.query<{ email: string }>(
    `SELECT email::text AS email
     FROM users
     WHERE role = 'finance'
       AND is_active = true
       AND notify_on_upload = true
     ORDER BY email`,
  );
  return result.rows.map((row) => row.email);
}

async function markSent(client: PoolClient, id: string): Promise<void> {
  await client.query(
    `UPDATE notification_outbox
     SET status = 'sent', sent_at = now(), last_error = NULL
     WHERE id = $1::bigint`,
    [id],
  );
}

async function markFailedAttempt(
  client: PoolClient,
  row: OutboxClaim,
  error: unknown,
  captureException?: (error: unknown) => void,
): Promise<void> {
  const attempts = row.attempts + 1;
  const message = redactEmailAddresses(errorText(error)).slice(0, ERROR_MAX);
  if (attempts >= MAX_DELIVERY_ATTEMPTS) {
    await client.query(
      `UPDATE notification_outbox
       SET status = 'failed', attempts = $2, last_error = $3
       WHERE id = $1::bigint`,
      [row.id, attempts, message],
    );
    captureException?.(new Error(`Notification ${row.id} failed after ${attempts} attempts.`));
    return;
  }
  const minutes = backoffMinutes(attempts);
  await client.query(
    `UPDATE notification_outbox
     SET attempts = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4)
     WHERE id = $1::bigint`,
    [row.id, attempts, message, minutes],
  );
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return 'The message could not be sent.';
}

export type OutboxMetrics = {
  pending: number;
  oldestPendingAgeSeconds: number | null;
};

/**
 * WHY: Phase 8 reads these two numbers. The age is the oldest pending row, so a stuck
 * message shows up even when newer rows keep the count looking small.
 */
export async function readOutboxMetrics(db: Pool): Promise<OutboxMetrics> {
  const result = await db.query<{ pending: number; oldest: number | null }>(
    `SELECT count(*)::int AS pending,
            EXTRACT(EPOCH FROM (now() - min(created_at)))::int AS oldest
     FROM notification_outbox
     WHERE status = 'pending'`,
  );
  const row = result.rows[0];
  return {
    pending: row?.pending ?? 0,
    oldestPendingAgeSeconds: row?.oldest ?? null,
  };
}

/**
 * WHY: the badge is the review queue. Voided slips are not waiting, and a queried or
 * verified slip has already left submitted. status = submitted is the predicate of
 * fuel_slips_review_queue_idx, so this count can use that index.
 */
export async function countAwaitingReview(db: Pool): Promise<number> {
  const result = await db.query<{ awaiting: number }>(
    `SELECT count(*)::int AS awaiting
     FROM fuel_slips
     WHERE status = 'submitted' AND voided_at IS NULL`,
  );
  return result.rows[0]?.awaiting ?? 0;
}
