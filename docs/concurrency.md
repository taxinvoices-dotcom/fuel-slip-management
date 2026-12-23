# Concurrency

Every counter and every state change below was checked. Each one is a single SQL statement, or it runs while the row is held with `SELECT ... FOR UPDATE`.

## Login failure count

`users.failed_attempts` is the lockout counter. Password login and a failed authenticator check both call `recordFailedLogin`.

Two requests can read 4 at the same time. If each then writes 5, the fifth failure never locks the account. The update is one statement:

```sql
UPDATE users
SET failed_attempts = failed_attempts + 1,
    locked_until = CASE
      WHEN (failed_attempts + 1) % 5 <> 0 THEN locked_until
      WHEN (failed_attempts + 1) = 5 THEN $2
      WHEN (failed_attempts + 1) = 10 THEN $3
      ELSE $4
    END
WHERE id = $1
RETURNING failed_attempts
```

The returned count is the number the database stored. The lock time is chosen from that new count inside the same statement. When the new count is not a multiple of five, `locked_until` is left as it is, so the second request does not clear the lock the first request just wrote. The audit row is inserted in the same transaction.

A successful login, a password change, an admin password reset, authenticator enrolment, an authenticator reset, and `clearFailedAttempts` set `failed_attempts = 0` in one statement. That is a clear, not an increment from a value this process read.

## Authenticator step and backup codes

`rememberTotpStep` updates `totp_last_step` only when the stored step is null or older than the code just accepted. Two requests that present the same code cannot both move the step, and the loser does not clear the failure count.

Enrolment sets `totp_enabled` and `totp_last_step` in one statement with `WHERE totp_enabled = false`. The second enrolment changes no row.

A backup code is burned with `UPDATE mfa_backup_code SET used_at = now() WHERE id = $1 AND used_at IS NULL`. The second use changes no row. The hash comparison before that update is a read. The burn is the state change.

## Notification attempts

`lockPending` claims due rows with `SELECT ... FOR UPDATE SKIP LOCKED`. The same transaction then runs `attempts = attempts + 1 ... RETURNING attempts` and, from that returned count, sets `status = 'failed'` or the next attempt time. A second worker skips the locked row, so it cannot send the same message or write a stale attempt count.

## Review badge

`maintain_fuel_slip_review_tally` adds or subtracts one from `fuel_slip_review_tally.awaiting` in the same transaction as the slip insert, void, or status change. The trigger is deferred until commit, so the tally row stays locked only for that update. The badge reads that one row. It does not count `fuel_slips`.

## Slip version

Correct, status change, and void lock the slip with `SELECT ... FOR UPDATE OF s`. The following `UPDATE` sets `version = version + 1` and still requires the version the client sent. Two corrections of the same version cannot both commit.

A driver's upload is guarded by `UNIQUE (driver_id, idempotency_key)`. A phone that retries the same key cannot insert a second slip.

## Credit void

`lockCredit` is `SELECT ... FOR UPDATE`. The void then sets `voided_at` only where it is still null. Two voids of the same entry cannot both succeed. The audit row commits with that update.

## Admin users and vehicles

Deactivating or editing a user, including the check that one active admin remains, locks the user row with `SELECT ... FOR UPDATE` before the change. Vehicle edits lock the vehicle row the same way. The change and its audit row commit together.

## Limits that live in one process

The request ceilings from `express-rate-limit` are counted in the memory of each API process. They are not in PostgreSQL. Two API containers each allow 300 requests a minute from one address, and each allows 20 login attempts from one address in fifteen minutes. A round-robin proxy splits the clients, so the office can pass about twice the single-server ceiling before either process answers 429. Restarting a container clears only that container's counters.

The scale proxy copies `X-Forwarded-For` from the laptop request when that header is present, so the lock check can use its own address. A request with no header still gets the Docker gateway address. Without the copy, every proxy login shares that gateway address, and a second run inside fifteen minutes can answer 429 before the account lock is reached. A normal deploy still overwrites the header at the public proxy.

The account lock is not one of those counters. `failed_attempts` and `locked_until` are columns on `users`, so both containers enforce the same lock. The photo queue is also per process: twenty photos may wait, and the twenty-first is a 503. `docker-compose.scale.yml` sets `PHOTO_QUEUE_WAITING_MAX` above twenty so the concurrency test can submit a hundred slips at once. A normal deploy leaves the variable unset and keeps twenty.

Every slip insert also updates the one `fuel_slip_review_tally` row. Those inserts queue on that row. The trigger waits until commit, so each upload holds the row for the tally update rather than for the audit and outbox writes as well. `DB_STATEMENT_TIMEOUT_MS` defaults to 5 seconds, and a waiter cancelled by that limit is SQLSTATE 57014, which the API returns as 500. The scale file raises the statement timeout, the connection checkout timeout, and `DB_POOL_MAX` so the queue can finish. Checkout waits as long as a statement may run. A checkout that still times out is 503 `OVERLOADED` with `Retry-After`, because the database is up and the phone can send the same idempotency key again. A normal deploy leaves the defaults, so one slow statement still cannot hold a connection.

A shared limiter replaces the in-memory map with one statement both containers run:

```sql
INSERT INTO rate_limit_bucket (bucket_key, window_start, hits)
VALUES ($1, $2, 1)
ON CONFLICT (bucket_key, window_start)
DO UPDATE SET hits = rate_limit_bucket.hits + 1
RETURNING hits
```

The request is refused when the returned `hits` is above the same ceiling the process uses today. The key is the address, or the user id for uploads, and `window_start` is the start of the current window. Both API containers then share one count, and a restart does not forget it. That table is not created yet. Adding a second counter in the application beside the in-memory one would let the two disagree, so the in-memory limiter stays until this statement is the only ceiling.
