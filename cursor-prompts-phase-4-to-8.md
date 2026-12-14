# Fuel Slip Management System: Cursor Build Prompts (continued)

1 Dec 2026 · continues the pack that ends at P3.6

Phases 0 to 3 stand as written. Start here at Phase 4. Same working rules: one prompt, one branch, one pull request, and do not start the next prompt until its check passes.

Two rules apply to every prompt below, on top of the Cursor rules from P1.2:

- The prompt lists the reasoning that must survive in the code. Each of those points becomes a `WHY:` comment next to the function that implements it.
- Tests ship in the same change. A prompt is not done when the screen looks right. It is done when the check passes.

Branch names are on each prompt. Commit in Conventional Commits form, and name the PRD items (F-numbers) in the pull request.

---

## Phase 4: Slip capture (F2, F3, F4, F5, F6, F16)

This phase is the driver path. A driver at a pump, often on weak signal, must get a photo and an amount into the system in under a minute, exactly once.

### Design decisions and their reasons

| Decision | Reason |
| --- | --- |
| The phone shrinks the photo, and the server shrinks it again | The 4G budget needs a small upload. The server still refuses to trust the phone, because a modified client could send a huge file or a file that is not a photo. |
| The server sets `slip_at` | F4: the driver cannot choose the date or time. The business day then comes from the database trigger written in P2.1. |
| Idempotency key created once on the phone and stored in IndexedDB | F16: a retry after a dropped signal must return the original slip, not create a second one. The unique key `(driver_id, idempotency_key)` is the real guard. Application checks alone lose races. |
| A likely duplicate is a warning, not a silent save and not a hard block | F6 says reject a missing photo or a bad amount, and warn about a likely duplicate. A hard block would stop a real second fill-up of the same amount on the same day. |
| Likely duplicate means same driver, same `business_date`, same amount, and not voided. The same photo checksum is a stronger warning of the same kind. | Those are the collisions finance actually hits. Different drivers with the same amount are normal and are not a warning. |
| Duplicate warning returns 409 and saves nothing | The driver decides on screen 3. The second request sends `acknowledgeDuplicate: true` with the same idempotency key. |
| Photo key is `slips/` plus a random uuid, `.jpg` | Guessable names and dates in the key are unnecessary. The bucket stays private either way. |
| Processed bytes are what get checksummed | The checksum proves the stored file was not swapped later. Checksumming the original would not match the file in the bucket after resize. |
| No photo in the email, and no photo left on the phone after a confirmed upload | Email is a weaker channel than the app. A lost phone must not still hold slip photos (PRD risk table). |
| History of a slip lives in `audit_log` | A second history table would drift from the audit log the PRD already requires. |

### P4.1 Private photo storage and processing

Branch: `feat/p4-photo-storage`

Goal: accept an image, prove it is an image, strip location data, shrink it, store it privately, and return a short-lived link only after a role check.

Why: section 11 of the PRD treats the photo as the sensitive object. The database stores a key, a checksum and a size. The file itself lives in a private bucket. Doing this before the slip endpoint exists means the slip transaction can call one function and trust the result.

Prompt:

```text
You are building the Fuel Slip Management System. Read the whole prompt before writing code. Follow .cursor/rules.

TASK
Add photo processing and private object storage used by the slip upload. No slip route yet.

BUILD
1. packages/shared: a zod schema for the non-file slip fields, exported for both apps:
   - amount: decimal string, one to six digits, optional decimal point and one or two digits. Reject more than two decimal places. Range after parsing: greater than 0 and at most 100000.00.
   - fuelType: 'petrol' | 'diesel'
   - litres: same decimal rules, optional, greater than 0 and at most 9999.99
   - vehicleId: uuid, optional
   - slipNumber: string, optional, 1 to 40 characters, letters, digits, space, hyphen only
   - idempotencyKey: uuid
   - acknowledgeDuplicate: boolean, default false
   Reject unknown keys.

2. apps/api/src/modules/photos/processPhoto.ts
   - Input is a Buffer plus a declared mime type. Do not trust the declared type.
   - Detect the real type from magic bytes (file-type). Allow only jpeg, png, webp, heic, heif.
   - Reject anything else, including svg, html, pdf and gif, with AppError code UNSUPPORTED_MEDIA, status 415.
   - Reject empty files and files over 8 MB before decode, code FILE_TOO_LARGE, status 413.
   - Use sharp: rotate using the orientation tag, then strip all metadata, resize to fit inside 1600x1600 without enlargement, output jpeg (mozjpeg, quality 80).
   - If the jpeg is still over 1.2 MB, lower quality in steps of 10 down to 50. If it is still over 1.2 MB, reject with code FILE_TOO_LARGE.
   - Return { buffer, checksumSha256 hex of the output bytes, byteLength, contentType: 'image/jpeg' }.
   - Limit sharp input pixels (failOn and limitInputPixels) so a decompression bomb cannot exhaust memory.

3. apps/api/src/modules/photos/storage.ts
   - S3 client pointed at S3_ENDPOINT, S3_REGION, S3_BUCKET and the keys from config. This same code talks to MinIO locally and to AWS in production. Force path-style when the endpoint is not AWS.
   - putPrivateObject(key, buffer): PutObject with ContentType image/jpeg, CacheControl no-store, and server-side encryption AES256. No public ACL.
   - signedGetUrl(key, expiresInSeconds): default 60 seconds. The URL is the only way to read a photo.
   - headObject for checksum metadata if you store the sha256 as user metadata, so a later integrity check does not have to download the file.
   - Keys look like slips/<uuid>.jpg where the uuid is random, generated on the server, and is not the slip id and not the original filename. Never use the client filename.

4. A bucket bootstrap script scripts/ensure-bucket.ts for local MinIO: create the bucket if missing, block public access, enable versioning when the server supports it. Document the matching AWS bucket rules in docs/photos.md: Block Public Access on, versioning on, default encryption on, TLS required, no public policy.

5. DELETE is not implemented. Replacing a photo is a later, audited action. This module only puts and signs.

6. Tests with a real MinIO from docker compose, skipped only when S3_ENDPOINT is unset, plus unit tests that do not need MinIO:
   - jpeg, png and a solid-colour image survive and come back as jpeg
   - a jpeg with an EXIF GPS block comes back with no EXIF (parse the output; assert no GPS IFD)
   - an HTML file renamed to .jpg is rejected
   - an SVG is rejected
   - a file over 8 MB is rejected before sharp
   - checksum is 64 hex chars and changes if the bytes change
   - signed URL works against MinIO and stops working after expiry (use a 1 second expiry in the test)
   - the object is not readable without a signature

REASONING TO PRESERVE IN COMMENTS
- WHY magic bytes and not the file extension: the extension is chosen by the sender.
- WHY the server resizes even though the phone will too: the phone is untrusted and the 1 MB budget has to be enforced where the file is stored.
- WHY GPS is stripped: a slip photo can contain the station location and the driver's movements. Section 11 requires location data to be removed.
- WHY the stored checksum is of the processed jpeg: that is the byte string sitting in the bucket.
- WHY the key ignores the original filename: filenames can contain paths and personal data.
- WHY signed URLs expire in 60 seconds: a copied link must die quickly; the app requests a new one after a role check.
- WHY pixel limits: a small file can expand into a huge bitmap and take the API down for everyone else.

Do not write the slip route in this prompt.
```

Check: unit tests pass; with MinIO running, a jpeg round-trips and an HTML file renamed to `.jpg` is rejected; `exiftool` or the test's EXIF parser shows no GPS on the stored object.

### P4.2 Create a slip exactly once

Branch: `feat/p4-create-slip`

Goal: the driver submits a photo and an amount, the server records the slip once, and finance's queue is created in the same database transaction.

Why: if the photo is stored and the row is not, you have an orphan file. If the row is stored and the outbox row is not, finance is never told. If two retries both insert, finance double-counts fuel. One transaction plus the unique idempotency key is what makes "exactly once" true under a bad signal and under two servers.

Prompt:

```text
You are building the Fuel Slip Management System. Follow .cursor/rules. Photo processing from P4.1 exists. Use it.

TASK
Implement POST /api/slips for an authenticated driver. Finance and admin may not submit slips in version 1 (403). Register the route through the policy helper from P3.4.

REQUEST
multipart/form-data with a single file field named photo and a text field named payload. payload is a JSON string validated by the shared zod schema from P4.1. Reject any other content type. Multer (or busboy) memory storage, one file, 8 MB limit. Do not write the upload to disk.

LOGIC, IN THIS ORDER
1. requireAuth and requireRole('driver'). The active-user check from P3.4 already applies.
2. Validate payload with the shared schema. Invalid amount or fuel type: 400 VALIDATION, nothing stored.
3. Missing file: 400 PHOTO_REQUIRED.
4. Run processPhoto. On failure return its AppError and store nothing in the database. The object store must not keep a file either: only call putPrivateObject after the duplicate decision says we are saving.
5. Compute business_date in Africa/Johannesburg for "now" using the same definition as the trigger, only so the duplicate check can run before insert. The trigger still sets the stored business_date. Comment why both exist: the pre-check needs the date before the row exists; the trigger is the source of truth on the row.
6. Duplicate check, only when acknowledgeDuplicate is not true:
   Find up to 5 non-voided slips for this same driver where business_date is today in Johannesburg AND amount is equal, OR photo_checksum equals the checksum you just computed.
   If any exist, return 409 with code POSSIBLE_DUPLICATE, the matches (id, businessDate, amount as a decimal string, fuelType, uploadedAt) and do not insert and do not store the photo.
7. Insert, in one withTransaction:
   - If a row with this driver_id and idempotency_key already exists, return that slip with HTTP 200 and body { slip, duplicate: false, idempotentReplay: true }. Do not store a second photo.
   - Otherwise INSERT the slip:
     driver_id from the session, never from the body
     slip_at = now() on the database (DEFAULT), never from the client
     amount and litres passed as numeric strings, not JavaScript numbers
     photo_key, photo_checksum, photo_bytes from the processed image
     status 'submitted'
     version 1
   - Catch unique violation on (driver_id, idempotency_key): another request won the race. Read that row and return it as an idempotent replay. Delete the object you may already have uploaded for the loser, best effort, and comment why a leftover object is acceptable only until the daily orphan sweep (add a TODO with a GitHub issue number, plus a small function listOrphanKeys that is not called automatically yet).
   - INSERT audit_log action 'slip_created' with after = the public slip fields, no photo bytes.
   - INSERT notification_outbox kind 'slip_uploaded', payload { slipId }, status pending.
   - Commit.
   Order inside the transaction: put the object BEFORE the insert only if you can delete it on rollback. Preferred order: process in memory, insert row, then put object, and if put fails ROLLBACK the transaction. A rolled-back slip with no photo is correct. A stored photo with no row is not, so do not put the object before a successful insert. If the process crashes between commit and put, the row exists and the photo put can be retried by resubmitting the same idempotency key: on idempotent replay, if headObject says the key is missing, put the new processed bytes only when the checksum matches the row. If the checksum differs, do not overwrite; return the existing slip and log an error. Comment this recovery path.

8. Response 201 for a new slip and 200 for a replay:
   { slip: publicSlip, warnings: [], idempotentReplay: boolean }
   publicSlip uses decimal strings for money and litres. Include id, fuelType, amount, litres, slipNumber, vehicleId, slipAt, businessDate, status, version. Do not include photo_key in the response. Clients fetch a URL from the photo endpoint.

9. GET /api/slips/:id/photo
   Driver: only if fuel_slips.driver_id equals the session user, in the SQL.
   Finance and admin: any non-voided slip. Voided slips are still viewable by finance and admin because investigation depends on them, and by the owning driver.
   On allowed: audit_log action 'photo_viewed' with entity id, then return { url, expiresAt }.
   On denied: 404, not 403, so a driver cannot learn that another driver's slip id exists. Comment why 404.

10. Rate limit stays as set in P3.6 (60 uploads per 10 minutes per user). A replay counts toward it. 429 must not delete anything.

TESTS
- Happy path stores one row, one object, one outbox row, one audit row. slip_at is server time. A client field slipAt in the payload is rejected as an unknown key.
- Amount 0, -1, 100000.01, and 10.555 are rejected and leave no row.
- Missing photo is rejected.
- Two parallel requests with the same idempotency key and same driver create one row. Use Promise.all in the test.
- The same key from a different driver is allowed (two rows).
- Same driver, same amount, same business day, acknowledgeDuplicate false: 409 and no row.
- The same request with acknowledgeDuplicate true: 201.
- A different amount on the same day: 201 with no warning.
- Driver B cannot get a photo URL for driver A's slip (404) and no audit photo_viewed is written for a denied view.
- Finance can get the URL and a photo_viewed audit row is written.
- Money columns read back as strings. 199.10 stays '199.10', not 199.1.

REASONING TO PRESERVE IN COMMENTS
- WHY the idempotency unique index is the guard and the lookup is only an optimisation.
- WHY the photo object is written after the row commit attempt is reversed: spell out the crash window you actually implemented and why that window does not double-count money.
- WHY 409 saves nothing: a warning that also saved would double-count if the driver walks away.
- WHY 404 for a slip the driver does not own.
- WHY outbox insert is inside the slip transaction: an email failure must not roll back the slip, but the INTENT to email must not be lost. The worker in P5.1 does the sending.
```

Check: tests pass against Testcontainers Postgres and local MinIO. Submit the same photo twice quickly and confirm one row in `fuel_slips` and one object in the bucket. A second fill-up of the same amount on the same day returns 409 until `acknowledgeDuplicate` is true.

### P4.3 The phone keeps the slip until the server confirms it

Branch: `feat/p4-offline-queue`

Goal: a dropped signal cannot lose the slip and cannot create two slips.

Why: F16 and the risk table. The queue has to live on the phone before the request starts, because the failure mode is "the request never finished", which includes the phone sleeping mid-upload.

Prompt:

```text
You are building the driver upload queue in apps/web. Follow .cursor/rules, including plain CSS. This prompt adds the queue library and a tiny debug page, not the final three-screen flow (that is P6.3). The queue must be usable by that later screen without rewriting it.

BUILD
1. apps/web/src/lib/photo/compress.ts
   Draw the chosen file onto a canvas, longest side 1600, export jpeg quality 0.7, and if the blob is over 1 MB reduce quality by 0.1 until under 1 MB or quality 0.5. Canvas export drops EXIF, including GPS. Comment why the server still repeats this work.
   Reject non-image files in the UI before they are queued.

2. apps/web/src/lib/queue/slipQueue.ts using IndexedDB (idb). Database name fsms, store pendingSlips, key = idempotencyKey.
   Record: idempotencyKey, createdAt, amount, fuelType, litres, vehicleId, slipNumber, acknowledgeDuplicate, blob, status ('queued'|'uploading'|'needs_decision'|'failed'), attempts, lastError, serverSlipId.
   - enqueue() creates the idempotency key ONCE with crypto.randomUUID and stores the blob before any network call. Return the key.
   - The key never changes for that attempt, including after a 409 the user accepts. Accepting the warning sets acknowledgeDuplicate true on the same record and queues it again.
   - flush() sends queued records one at a time, oldest first. multipart request to /api/slips with credentials.
   - On 201 or 200: delete the whole record, including the blob.
   - On 409 POSSIBLE_DUPLICATE: set status needs_decision and store the matches. Do not retry automatically.
   - On 401: stop the flush and surface the error. Do not delete the blob.
   - On 429: stop and retry after Retry-After. Do not increase a tight loop.
   - On network failure or 502/503/504: leave the record queued, attempts += 1, backoff 2s, 8s, 30s, then 2 min, capped at 2 min.
   - On 400/413/415: status failed with the server message. Keep the blob so the driver can fix and resend, but do not auto-retry a validation error.

3. Start a flush when the app loads, when window goes online, and when a new record is enqueued. Use the Background Sync API when the browser has it, tag 'slip-upload', and always keep the online-event path because iOS does not support Background Sync. Comment that.

4. Service worker: the queue logic stays in the page, not in the service worker, except the sync event which posts a message to an open client or, if none, does a one-shot flush only if you can do it without duplicating the IndexedDB schema in two places. Prefer: the sync event calls clients.matchAll and postMessage('flush'). If there is no client, skip. The next open of the app flushes. Comment why the worker does not upload by itself: one implementation of the idempotency rules, not two.

5. Never copy the blob into localStorage or sessionStorage.

6. A dev-only page /dev/queue (imported only when import.meta.env.DEV) that shows pending records and a button to flush. Not included in the production router.

TESTS (Vitest, fake IndexedDB, mocked fetch)
- enqueue writes the blob before fetch is called. A fetch that throws leaves the record in place.
- two flushes in parallel do not send the same key twice (an in-memory lock).
- 200 deletes the record.
- 409 sets needs_decision and does not delete the blob.
- 503 then 201 results in one stored record and one successful POST body, same idempotency key both times.
- validation 400 does not spin.

REASONING TO PRESERVE IN COMMENTS
- WHY the key is minted before the request and then frozen.
- WHY the blob is deleted only after 200/201: until then the server might not have it.
- WHY validation errors are not retried.
- WHY iOS needs the online event.
```

Check: in the dev page, turn the network off, enqueue a slip, turn the network on, and see one POST and an empty queue. Repeat with the server stopped and confirm the blob is still there after refresh.

### P4.4 A driver sees only their own slips

Branch: `feat/p4-my-slips-api`

Goal: the driver's history list, fast and incapable of returning someone else's rows.

Why: F12 is for finance. Drivers still need to confirm that today's slip was accepted. The ownership rule from P3.4 is enforced in the SQL, not only in the handler.

Prompt:

```text
Implement GET /api/slips/mine for role driver.

QUERY
- SQL always contains driver_id = $sessionUser and voided slips are included so a driver can see that finance rejected one, but mark them voided.
- Keyset pagination: query params limit (default 20, max 50) and cursor (uploaded_at plus id, both required together, opaque base64url).
- ORDER BY uploaded_at DESC, id DESC.
- The comparison for the next page is (uploaded_at, id) < (cursorUploadedAt, cursorId) using a row comparison, so two slips in the same millisecond cannot be skipped or repeated.
- Select only the public fields. Do not select photo_key. Amount stays a decimal string.
- Response: { slips, nextCursor }. Empty list is 200 with slips: [].

INDEX
This query is served by (driver_id, uploaded_at DESC, id DESC) from P2.1. In the test, run EXPLAIN (FORMAT JSON) and assert the plan uses that index and does not sequentially scan fuel_slips. Use a few thousand rows in the test, not 500,000 (the large set is Phase 7).

TESTS
- Driver A does not see driver B's slips even if they pass B's cursor.
- Page boundaries are stable when two rows share uploaded_at.
- limit above 50 is rejected.
- No session: 401. Finance calling this route: 403 (finance uses the finance list in Phase 5).

REASONING TO PRESERVE IN COMMENTS
- WHY keyset and not OFFSET: OFFSET gets slower as the driver pages forward and skips rows under concurrent inserts.
- WHY the driver id is a bound parameter inside the SQL and not a filter after the query returns.
```

Check: tests pass, including the plan assertion. A driver token cannot read another driver's page by editing the cursor.

---

## Phase 5: Finance (F7 to F13, F15 read side)

Totals are calculated by PostgreSQL from the saved rows. Nothing in this phase stores a total.

### Design decisions and their reasons

| Decision | Reason |
| --- | --- |
| Email is sent by a separate worker from `notification_outbox` | A slow mail provider must not make the driver wait at the pump, and a mail outage must not lose the slip. |
| The dashboard badge is a cheap poll, not a websocket | A count query on the submitted-status index is enough for a handful of finance users. Websockets would add connection state you then have to secure. |
| Poll every 30 seconds, and only while the tab is visible | Saves battery on a phone and avoids idle load. |
| Email contains no photo and no full slip image link that bypasses login | The link is the normal app URL. The session cookie is what reveals the photo. |
| Week boundaries come from `WEEK_STARTS_ON` in Johannesburg time | The PRD leaves the week definition open. One config value keeps the SQL and the tests aligned. |
| A balance snapshot means "credit remaining at the start of `effective_from`, before that day's slips and top-ups" | This is the definition finance must agree to. It is the one most likely to change the number they compare to Engen. It lives in one SQL function, not in the UI. |
| Remaining credit = baseline balance + top-ups on or after that date − non-voided slips on or after that date, up to the as-of date | Matches the default chosen before Phase 1. If no balance exists, still compute top-ups minus slips, and say `baseline: null` so the screen can ask finance to record one. |
| Corrections use `version` | Two finance users editing one slip must not overwrite each other. |
| Correction history is `audit_log`, action `slip_corrected` | One history. The before/after JSON is the original and the new value. |
| Exports are generated on the server and capped | A browser that sums money will eventually use floating point. A multi-hundred-megabyte export will time out. Version 1 finance volumes are about a thousand slips a month. |
| Cells that start with `=`, `+`, `-` or `@` are prefixed with a single quote in CSV and Excel | Stops a slip number from becoming a formula when finance opens the file. |

### P5.1 Alerts that cannot lose a slip

Branch: `feat/p5-outbox-alerts`

Goal: every new slip emails active finance users who have `notify_on_upload`, and the dashboard can show how many slips are still unreviewed.

Why: F7. The upload path already inserted the outbox row. This prompt is the sender, and it must be safe to run twice.

Prompt:

```text
Build the notification worker and the finance badge count.

WORKER apps/api/src/worker.ts
- A separate process from the HTTP server. npm script worker.
- Loop: every 2 seconds, in a transaction, SELECT pending outbox rows where next_attempt_at <= now() ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED.
- For kind 'slip_uploaded', load the slip and the active finance users with notify_on_upload = true and a non-null email.
- Send one email per finance user through an EmailSender interface. Implement Resend when EMAIL_PROVIDER=resend, and a Mailpit SMTP sender when EMAIL_PROVIDER=smtp (local default). Choose with config, do not scatter provider ifs through the worker.
- Subject: Fuel slip R{amount} ({fuel type}) from {driver name}
- Body: driver, amount, fuel type, vehicle registration if any, business date, and a link to APP_ORIGIN + /finance/slips/{id}. Plain text and a simple HTML alternative. No photo, no attachment, no signed URL.
- On full success: status sent, sent_at now.
- On failure: attempts += 1, last_error the message with the email address redacted, next_attempt_at = now + min(60 minutes, 2^attempts seconds). After 8 attempts, status failed. A failed email does not change the slip.
- Sending is idempotent at the slip level: include slip id in the payload and, before sending, skip if this outbox row is already sent. Do not try to dedupe across rows; each upload has one row.
- Do not log the full recipient list at info level. Log slip id, outbox id and the count of recipients.

DOCKER COMPOSE
Add the worker service, same image/build as the API, command the worker, depends on postgres and mailpit.

API
GET /api/finance/unreviewed-count for role finance (and admin), MFA required.
Returns { count } where count is the number of non-voided slips with status 'submitted'.
This query must use the partial index on uploaded_at WHERE status = 'submitted'. Assert that with EXPLAIN in the test.

EMAIL COPY
Keep it short enough to read on a phone. Do not include the driver's phone number.

TESTS
- Creating a slip (helper that inserts a slip and an outbox row) results in one Mailpit message per opted-in finance user after the worker ticks. Use Mailpit's HTTP API at port 8025.
- A finance user with notify_on_upload false gets nothing.
- An inactive finance user gets nothing.
- Mailpit down: the slip row remains, outbox stays pending, attempts increase, the worker does not throw out of its loop.
- A second worker process running concurrently does not send two emails for one outbox row (SKIP LOCKED test: hold a lock in one client and assert the other picks a different row or nothing).
- The email body contains the amount and does not contain a signed S3 URL.

REASONING TO PRESERVE IN COMMENTS
- WHY SKIP LOCKED: two workers or a restart mid-send must not double-send, and must not block each other.
- WHY the HTTP request never calls the mail provider.
- WHY backoff is capped: a bad address should not turn into a tight loop, and it should not delay newer slips forever because the query orders by id and skips rows whose next_attempt_at is in the future. Confirm the query filters next_attempt_at so a failing row does not block the rest. Comment that specifically.
```

Check: submit a slip locally, see the message in Mailpit at `http://localhost:8025`, stop Mailpit, submit another, confirm the slip still exists and the outbox row is pending, start Mailpit, and see the delayed message go out.

### P5.2 Totals for today, this week and this month

Branch: `feat/p5-totals`

Goal: finance sees totals that match the sum of the rows to the cent, for the South African business day, with filters.

Why: F8 and the accuracy requirement. The numbers finance will defend to management come from this query. It is one statement, with `SUM`, grouped or filtered in SQL, never added up in JavaScript.

Prompt:

```text
Implement the finance totals API.

TIME
- Use a single module apps/api/src/lib/businessTime.ts.
- Time zone Africa/Johannesburg. Do not use the server's local zone.
- today: the current date in that zone.
- week: the week containing today, starting on WEEK_STARTS_ON (0 Sunday through 6 Saturday, default 1 Monday) and ending six days later. Compute the start as a date in that zone, not as a UTC midnight.
- month: the first and last calendar date of the current month in that zone.
- The SQL filters on business_date, which the trigger already stored in that zone. Do not write slip_at AT TIME ZONE in the totals query. Comment why: the trigger exists so this query can be a plain date range on an indexed column.

ENDPOINT
GET /api/finance/totals
Roles: finance, admin. MFA required.
Query params, all optional, validated by zod, unknown keys rejected:
- driverId uuid
- vehicleId uuid
- fuelType petrol|diesel
- asOf date (YYYY-MM-DD) default today in Johannesburg. Used to compute the day, week and month windows as if "today" were asOf, so tests and finance can look at a past day. asOf cannot be in the future.

RESPONSE decimal strings, not numbers:
{
  currency: 'ZAR',
  zone: 'Africa/Johannesburg',
  weekStartsOn: 1,
  windows: { day: {start, end}, week: {start, end}, month: {start, end} },
  totals: { day, week, month },
  byFuelType: { day: {petrol, diesel}, week: {...}, month: {...} },
  filters: { driverId, vehicleId, fuelType }
}

SQL
One query for the three windows and the fuel split is ideal, using SUM(amount) FILTER (WHERE business_date BETWEEN ... AND fuel conditions).
COALESCE each sum to 0.
Always exclude voided_at IS NOT NULL.
Amount is numeric. Cast the result to text in SQL (amount::text style via to_char(sum, 'FM999999990.00')) so the node driver never parses it as a float. Comment why to_char and not a JS format of a number.

A second endpoint GET /api/finance/totals/breakdown
Same filters plus groupBy=driver|vehicle|fuelType (required).
Returns rows of { key, label, day, week, month } sorted by month total descending, limit 100.
Driver label is the user's name. Vehicle label is the registration. Unknown vehicle groups as 'unassigned'.
This is still SQL GROUP BY, not grouping in JS.

INDEX
The partial index (business_date, fuel_type) INCLUDE (amount, driver_id, vehicle_id) WHERE voided_at IS NULL must be usable. Add a comment in the SQL file naming that index.
If EXPLAIN on the filtered-by-driver query shows a sequential scan once the table is large, add a further index (driver_id, business_date) WHERE voided_at IS NULL in a new migration and justify it with the plan. Do not add it speculatively on an empty table; the Phase 7 load test is the gate. For this prompt, assert the plan on a few thousand rows does not sequentially scan.

TESTS, exact cents
Build fixtures with SQL inserts, not the HTTP layer, so the dates are controlled. Then call the HTTP layer too.
1. Slips of 10.10, 0.20 and 0.30 on the asOf day sum to 10.60, not 10.599999.
2. A slip at timestamptz 2026-12-01 21:59:00+00 (23:59 SAST) has business_date 2026-12-01 and counts in 1 Dec.
3. A slip at 2026-12-01 22:30:00+00 (00:30 SAST on 2 Dec) counts in 2 Dec and not in 1 Dec.
4. With WEEK_STARTS_ON=1 and asOf=2026-12-03 (Wednesday), the week is 2026-11-30 through 2026-12-06. A slip at 2026-12-06 22:30:00+00 (Monday 00:30 SAST on 7 Dec) does not count in that week.
5. A voided slip is excluded.
6. Filter driverId excludes other drivers. Filter fuelType petrol excludes diesel.
7. An empty period returns '0.00', not null.
8. Driver role receives 403.
9. A client-supplied total in the query string is an unknown key and is rejected. There is no request body that can set a total.

REASONING TO PRESERVE IN COMMENTS
- WHY business_date and not a time-zone conversion per row.
- WHY sums are formatted in SQL.
- WHY asOf exists: tests and "what did Monday look like" without a second code path.
- WHY voided rows are excluded from totals but not deleted.
```

Check: the nine tests pass. Add 10.10, 0.20 and 0.30 and see `10.60` in the JSON. Shift a slip across 22:00 UTC and watch the day total move.

### P5.3 Engen credit and what remains

Branch: `feat/p5-credit`

Goal: finance records a balance or a top-up, and the system shows the credit left after fuel spend.

Why: F9 and the Engen-mismatch risk. The remaining figure is the number someone will compare to the Engen account. It has one definition, in one SQL function, with tests pinned to that definition.

Prompt:

```text
Implement Engen credit.

DEFINITION, write this as a comment above the SQL function and in docs/credit.md
A balance row means: this is the credit remaining at the START of effective_from, before slips and top-ups on that date.
As of date D:
- baseline = the latest non-voided balance whose effective_from is on or before D. "Latest" is ordered by effective_from DESC, created_at DESC.
- If no baseline exists, baseline amount is 0 and baseline date is the beginning of time, and the response says baseline: null.
- topups = sum of non-voided top_up rows with effective_from >= baseline.effective_from and effective_from <= D. When baseline is null, sum all top-ups up to D.
- spend = sum of non-voided fuel_slips with business_date >= baseline.effective_from and business_date <= D.
- remaining = baseline.amount + topups - spend.
All three are numeric. Return them as decimal strings via to_char.

Put this in a SQL function engen_credit_remaining(as_of date) RETURNS TABLE (...), created in a migration, so the API and the tests call the same function. The function is STABLE. Comment why a function and not application code: a future export and the dashboard cannot drift apart.

API, finance and admin, MFA
- POST /api/finance/credit { type: 'top_up'|'balance', amount, effectiveFrom, note? }
  amount is a decimal string. top_up must be > 0. balance may be 0 (the account can be exhausted) but not negative. effectiveFrom is a date, not in the future by more than 1 day (clock skew), and not more than 2 years in the past unless the body includes a field backdateConfirmed: true. Comment why the backdate guard exists: a balance dated last year silently changes every remaining-credit figure since then.
  Audit action credit_recorded.
- POST /api/finance/credit/:id/void { reason } sets voided_at, does not delete, audit credit_voided with reason. Reason required, 5 to 500 chars.
- GET /api/finance/credit?limit=&cursor= lists entries, keyset by (effective_from, created_at, id), newest first.
- GET /api/finance/credit/remaining?asOf= returns { asOf, baseline: { id, amount, effectiveFrom } | null, topups, spend, remaining }.

WORKED EXAMPLE, encode as a test
- Balance 10000.00 effective 2026-12-01
- Top-up 2000.00 effective 2026-12-10
- Slips: 500.00 on 2026-11-30, 300.00 on 2026-12-01, 450.50 on 2026-12-15, and a voided slip 100.00 on 2026-12-02
- A voided top-up 999.00 on 2026-12-05
- asOf 2026-12-15
- remaining = 10000.00 + 2000.00 - 300.00 - 450.50 = 11249.50
- The November slip is before the baseline and must not be subtracted.
- A second balance 5000.00 effective 2026-12-20 becomes the baseline after that date, and the December 1 balance stops affecting remaining as of 2026-12-20.

Also test: driver 403; negative amount rejected; top-up of 0 rejected; void then the remaining figure moves; two balances on the same effective_from and the later created_at wins.

REASONING TO PRESERVE IN COMMENTS
- WHY "start of day" and not "end of day": slips on the balance date belong to that business day and must reduce the credit finance just said they had that morning. If finance instead takes the balance from an Engen statement at end of day, they should date the snapshot the next morning. Write that instruction into docs/credit.md in plain language for the finance user, not only for developers.
- WHY a later snapshot replaces the earlier one rather than adding to it: a snapshot is a measured level, not a movement. Top-ups are the movements.
```

Check: the worked example returns `11249.50`. Void the top-up and it returns `9249.50`. Record a new balance and the old one no longer changes the later remaining figure.

### P5.4 Review, query and correct

Branch: `feat/p5-review-correct`

Goal: finance can mark a slip verified or queried, and can correct a field without losing the original value.

Why: F10 and F11. A wrong amount is the main way the Engen total goes off. The photo stays next to the entry so finance is checking the slip, not a typed number alone. The version column stops two people saving over each other.

Prompt:

```text
Implement finance review.

GET /api/finance/slips
Roles finance, admin. MFA.
Filters via zod: status, driverId, vehicleId, fuelType, businessDateFrom, businessDateTo, amount (exact decimal string), amountMin, amountMax, slipNumber (exact).
Keyset pagination on (uploaded_at DESC, id DESC), limit default 20 max 50.
Include driver name and vehicle registration by JOIN, not by a query per row. One SQL statement. Assert in a test that a page of 20 executes a single SELECT (count statements in the test pool wrapper).
Amount fields are decimal strings.
Voided slips are hidden unless includeVoided=true.

GET /api/finance/slips/:id
The slip, driver name, vehicle, and corrections: the audit_log rows for this entity where action is slip_corrected or slip_voided or slip_status_changed, newest first, limited to 50. Do not return photo_key. The client uses the photo endpoint.

POST /api/finance/slips/:id/status { status: 'verified'|'queried', note? }
Only finance and admin.
Sets status, reviewed_by, reviewed_at. Audit slip_status_changed with before and after status.
A voided slip cannot change status (409).

POST /api/finance/slips/:id/corrections
Body: { version, reason, patch }.
patch may include amount, litres, fuelType, vehicleId, slipNumber, notes. At least one field. Unknown fields rejected. driverId, slipAt, photoKey, status, idempotencyKey are rejected. Comment why the photo and the driver and the time are not patched here: changing them rewrites who bought the fuel and when. Photo replacement is out of version 1. If the amount is wrong because the photo is the wrong slip, finance voids this slip and the driver submits the right one.
reason: 5 to 500 characters.
UPDATE ... SET <fields>, version = version + 1, updated_at = now() WHERE id = $id AND version = $version AND voided_at IS NULL.
If no row updated, 409 VERSION_CONFLICT and do not write a misleading audit row.
Audit slip_corrected with before and after of the changed fields only, plus reason.
Money still numeric strings in SQL.

POST /api/finance/slips/:id/void { version, reason }
Sets voided_at, version + 1, same conflict rule. Audit slip_voided. The row stays. Totals exclude it because they filter voided_at.

TESTS
- Status change writes audit and reviewed_by.
- Correction of 100.00 to 180.50 changes the day total by 80.50 exactly.
- Two corrections with the same version: one 200, one 409, and the stored amount is the winner's amount, not a mix.
- A driver calling these routes gets 403.
- A driver fetching GET /api/finance/slips gets 403.
- patch.driverId is rejected and the driver_id column is unchanged.
- Voided slip drops out of GET /api/finance/totals and remains on GET by id.
- Audit before/after does not contain password, photo bytes or photo_key.

REASONING TO PRESERVE IN COMMENTS
- WHY version in the WHERE clause.
- WHY void is not a status value alone: the status still says what finance thought, and voided_at says it no longer counts. Keep both.
- WHY one SELECT with JOINs.
```

Check: correct an amount and reload totals; the cent difference matches. Open two sessions, save both, and confirm the second gets a conflict instead of a silent overwrite.

### P5.5 Find a slip in under 30 seconds

Branch: `feat/p5-search`

Goal: the search behind F12, including opening the photo, using the indexes already designed.

Why: the success measure is "under 30 seconds to retrieve a slip by date, driver or amount". The API makes that possible by filtering on indexed columns and returning a small page. The screen that makes it feel fast comes in P6.5, but the query has to be fast first.

Prompt:

```text
Search is GET /api/finance/slips from P5.4. In this prompt do not invent a second search endpoint. Close the gaps:

1. Migration: an index on slip_number WHERE slip_number IS NOT NULL, with a WHY comment naming the exact-match search. Do not add a trigram index. Finance picks a driver and a vehicle from lists; they type a slip number, an amount and a date. Say that in docs/search.md so the UI prompt does not add a slow LIKE on driver name.

2. GET /api/drivers/options and confirm GET /api/vehicles/active from P3.5. Options returns id and name for active drivers only, role finance and admin. Ordered by name. This is a few hundred rows at most; no pagination. Comment why a dropdown beats a free-text name search at this size.

3. Amount filter uses an indexable comparison on the numeric column, parameters bound as numeric, not applied in JavaScript after fetching.

4. Date filter is on business_date.

5. Add a test that inserts slips across dates, drivers, amounts and slip numbers and asserts each filter returns only the matches, including a combined filter (one driver, one day, one fuel type).

6. Photo: the endpoint from P4.2 is enough. Add a test that opening a photo from a search result writes photo_viewed once per call, so repeated refreshes are visible in the audit log. Comment why we still audit repeats: section 11 says every access is logged, and a refresh is an access.

7. EXPLAIN tests for: date range, exact amount, driver plus date, slip number. None of them may sequentially scan fuel_slips at a few thousand rows.

REASONING TO PRESERVE IN COMMENTS
- WHY there is no ILIKE '%name%' query.
- WHY each photo view is an audit row even for the same user.
```

Check: the filter tests and plan tests pass. You can find a seeded slip by its amount and by its slip number.

### P5.6 Export to CSV, Excel and PDF

Branch: `feat/p5-export`

Goal: finance can take the same numbers out of the system without retyping them.

Why: F13. The export must use the same filters and the same SQL sums as the screen. A second calculation in the spreadsheet would create two "truths".

Prompt:

```text
Implement exports for finance and admin, MFA required.

POST /api/finance/exports
Body: { format: 'csv'|'xlsx'|'pdf', filters: the same zod object as the list filters, includeTotals: boolean }
The filter schema is the shared one used by GET /api/finance/slips. Do not copy it.

BEHAVIOUR
- Stream the response. Do not build a giant string of every row in memory if the driver can stream; for xlsx and pdf, build the file but refuse above the cap before you start.
- Caps: csv 50,000 rows, xlsx 10,000, pdf 2,000. Over the cap: 413 EXPORT_TOO_LARGE with a message telling the user to narrow the dates. Comment why pdf is the smallest: a PDF of thousands of rows is slow to build and useless to read; finance uses CSV for the big pull.
- Columns: business date, uploaded at in Africa/Johannesburg formatted as YYYY-MM-DD HH:mm, driver name, vehicle, fuel type, amount, litres, slip number, status, voided (yes/no). Times written as SAST with the offset stated in the header, not as the server's zone.
- Amounts are decimal strings with two digits.
- CSV: UTF-8 BOM so Excel opens rand text correctly, comma separated, RFC 4180 quoting. If a cell starts with =, +, -, or @, prefix a single quote. Same for Excel text cells. Test this with a slip number =CMD().
- When includeTotals is true, add a totals block computed by the same SQL as P5.2 for the filtered set (sum of the exported population, not "today" unless the filter is today). Do not SUM the formatted strings in JavaScript. Run the SQL sum and emit that text.
- PDF: pdfkit, A4 landscape, a short header (filters, generated at, generated by name), a table, and the totals. No remote images and no slip photos. Helvetica only, no downloaded fonts.
- xlsx: exceljs, one sheet Slips, one sheet Totals when requested. Amount column is numeric with two decimal places BUT the value is set from the cents integer (Money helper) divided using Excel's number type from an integer, not from parseFloat of a float expression. Practical approach: write the decimal string and set Excel's z: '0.00', and also write the SQL total into the Totals sheet as a string in a text column labelled so nobody re-sums a float. Comment the trade-off you chose. Preferred: keep amount as text '1234.50' in all three formats so Excel cannot binary-round it, and put the SQL total in the totals block as text too. Do that. Finance can still add the column; the authoritative total is the totals block. State that in a header row: "Amounts are exact decimal text. Use the Totals sheet as the figure to reconcile."
- Audit export_created with the format, the filters and the row count. No row contents in the audit payload.
- Rate limit: 10 exports per 10 minutes per user.
- Content-Disposition attachment, filename fuel-slips-YYYYMMDD-HHmm.{ext} in Johannesburg time.
- Cache-Control: no-store.

TESTS
- A known set of rows sums, in the totals block, to the same string as GET /api/finance/totals for that filter.
- A voided slip is excluded when includeVoided is not set.
- The formula-injection slip number is prefixed.
- Driver gets 403.
- 2,001 rows for pdf returns 413 and writes no audit success row (it may write nothing, or write export_rejected; pick export_rejected and test it).
- CSV of amounts 0.10 and 0.20 contains those exact strings.

REASONING TO PRESERVE IN COMMENTS
- WHY text amounts rather than JavaScript numbers.
- WHY the totals block is a separate SQL sum.
- WHY formula prefixing.
- WHY the cap.
```

Check: export a month from the dev seed, open the CSV, and confirm a total you also see on the totals endpoint. Put a slip number of `=1+1` in a fixture and confirm the file shows it as text.

### P5.7 Audit log the admin can actually read

Branch: `feat/p5-audit-api`

Goal: the administrator can answer "who viewed or changed this record".

Why: F15. Writing the log was required in earlier prompts. This prompt is the read side, which is what makes the log useful, and it is admin-only because it contains IP addresses and a trail of every slip viewed.

Prompt:

```text
GET /api/admin/audit
Role admin, MFA.
Filters: actorId, action, entityType, entityId, from, to (timestamptz range).
Keyset on (at DESC, id DESC), limit max 50.
Response fields: id, at, actorId, actorName (join users, null if the actor was removed from the payload but keep the id), actorRole, action, entityType, entityId, reason, requestId. 
Do NOT return ip, user_agent, before or after in the list endpoint. Those can contain more than the list needs and make the list slow and easy to over-share.

GET /api/admin/audit/:id
The full row, including before and after and ip and user agent.
Still strip any JSON key named password, passwordHash, totpSecret, secret, token, or cookie if one ever landed in the payload. Strip on read even though writers were told not to store them. Comment why defence in depth.

Finance does not get this route. Finance already sees a slip's correction history on the slip detail from P5.4.

TESTS
- A non-admin receives 403.
- Filters work.
- A seeded before payload that includes passwordHash is returned without that key.
- Pagination does not skip rows with the same timestamp.

REASONING TO PRESERVE IN COMMENTS
- WHY the list omits the large JSON and the IP.
- WHY redaction happens on read.
```

Check: log in as admin, call the endpoint, see the slip_created rows from earlier tests, and confirm a finance token is refused.

---

## Phase 6: The web app

Drivers will use this on a phone, outdoors, with fuel on their hands. Finance must find a slip in under 30 seconds. The PRD limit is three screens to submit, large touch targets, and no training manual.

### Design decisions and their reasons

| Decision | Reason |
| --- | --- |
| Three screens: photo, details, check | Counts as three or fewer. The duplicate warning stays on the check screen so a warning does not add a fourth step. |
| Camera and gallery are two buttons | On iPhones, a single input with `capture` often will not open the gallery. The PRD requires both. |
| Amount is a big text field with `inputmode="decimal"` | A spinner is slow and easy to mis-tap. Decimal keypad is the fastest honest input. |
| Petrol and diesel are a two-button control, not a dropdown | One tap, readable in sunlight, no hunting through a list of two. |
| Optional fields are behind "More details" | Litres, vehicle and slip number are Should, not Must. Hiding them keeps the common path under a minute. |
| Slips are cards on a phone, a table from 768px up | A wide table forces horizontal scrolling, which hides the amount. |
| One sans-serif system font stack | A downloaded font blocks first paint and spends the 2 second budget. |
| The shell does not cache API or photo URLs | Already decided in P1.4. The UI must not add a second cache. |
| After login, go back to the page the user wanted | A finance email link should land on that slip, not on a generic home page, once the session exists. SameSite=Lax was chosen for this. |

### P6.1 Shared mobile components

Branch: `feat/p6-ui-foundation`

Goal: the small set of components every screen uses, in plain CSS, matching the tokens from P1.4.

Why: if each screen invents its own button, the 48px target and the focus ring will be forgotten on the one screen a driver uses.

Prompt:

```text
Build shared components in apps/web/src/components. Each is a folder with a tsx file and a css file. No inline styles, no CSS-in-JS, no component library. Use the custom properties from tokens.css.

COMPONENTS
- Button: variants primary, secondary, ghost, danger. min-height and min-width 48px. width 100% on viewports under 768px for primary. :focus-visible uses the token focus ring. Disabled state is visible and does not look like the primary state. type is required in the props so a button inside a form cannot accidentally submit.
- TextField: label element tied with htmlFor, hint and error text with ids wired through aria-describedby. Font size 16px or larger so iOS does not zoom. inputmode can be set by the caller.
- AmountField: a TextField that shows an R prefix, inputmode decimal, autocomplete off, and does not itself parse floating point. It emits the raw string. Validation messages come from the shared zod schema so the phone and the server say the same thing.
- SegmentedControl: two or three options, radiogroup semantics, each option at least 48px, selected state not conveyed by colour alone (also a weight or an underline).
- Banner: info, warning, error, with role=status or role=alert as appropriate.
- EmptyState, ErrorState, Skeleton: each accepts a title and, for error, a retry button.
- OfflineBar: fixed at the top when navigator.onLine is false, and when a queue flush is failing. Text: "You are offline. Your slip is saved on this phone and will send when you have signal."
- Modal: focus trapped, Escape closes, labelled by its heading, background click does not close when the modal is a destructive confirm. Comment why destructive confirms do not close on backdrop click: a slip of the thumb must not void a record.
- Card: the mobile slip card. Shows date, amount, fuel type, status.

PAGES
Do not redesign login yet. Do add a RouteGuard component used by the router:
- no session: redirect to /login?next=<path>
- mustChangePassword: only /change-password
- finance or admin without mfaVerified: only /mfa
- driver hitting /finance or /admin: a simple "You do not have access" page, not a redirect loop
- finance hitting /submit: allowed to see it or not? Not allowed. Finance accounts must not be shared as driver accounts.  Show no access.

STYLES
Mobile first. At min-width 768px, page content max-width 960px, centered. Respect prefers-reduced-motion by removing skeleton shimmer; the skeleton can be a static block.

TESTS
Testing Library: AmountField associates its label; the segmented control is a radiogroup; the route guard sends a driver away from /admin; the offline bar appears when you dispatch an offline event.

REASONING TO PRESERVE IN COMMENTS
- WHY 16px inputs.
- WHY two visual cues on the selected fuel type.
- WHY the route guard reads /api/auth/me and does not trust a role stored only in localStorage. Do not store the role in localStorage. Keep it in memory from /api/auth/me.
```

Check: tab through a sample page built from these components on a phone-sized viewport. Every control shows a focus ring and is at least 48px. `npm run build -w apps/web` still lazy-loads routes.

### P6.2 Sign-in screens

Branch: `feat/p6-auth-screens`

Goal: login, forced password change, and two-factor enrolment and challenge.

Why: a driver who cannot get in will go back to WhatsApp. The form has to be obvious, and it must not reveal whether the email exists (the API already returns one message; the UI must show that message unchanged).

Prompt:

```text
Build the auth pages in plain CSS.

/login
- Email and password, labelled, autocomplete username and current-password.
- One primary button, Sign in.
- On 401, show the server message as-is. Do not add "Did you mean to register?" There is no self-registration. Comment why.
- On 429, show "Too many attempts. Try again in N seconds" using Retry-After when present.
- While the request is in flight, disable the button and show "Signing in".
- After success, if mustChangePassword, go to /change-password. If mfaRequired and not mfaVerified, go to /mfa. Otherwise go to next query param if it is a relative path starting with /, else drivers go to /submit and finance/admin go to /finance. Reject next values that start with // or contain a host. Comment why: an open redirect would turn the login page into a phishing step.

/change-password
- Current password, new password, confirm. Policy hint: "At least 10 characters. Do not use a common password."
- Do not demand symbols. The API rejects common passwords; show its message.

/mfa
- If not enrolled: a short explanation, the QR code from the setup endpoint as an img with alt text, the secret as text as well so a phone that cannot scan can still type it, then a 6-digit code field inputmode numeric. After verify, show the ten backup codes once, with a button "I have saved these" that is required before continuing. Comment why the codes are not shown again: the server only stored hashes.
- If enrolled: one code field and a link "Use a backup code" that swaps the field. Do not show both at once.

/login and /mfa usable at 360px wide. No horizontal scroll.

TESTS
- The open-redirect next=https://evil.example is ignored.
- The 401 message from the server is what appears on screen.
- Backup codes step blocks Continue until the confirmation button is pressed.

REASONING TO PRESERVE IN COMMENTS
- WHY there is no registration link.
- WHY next is a relative path only.
```

Check: log in as a seeded finance user, enrol TOTP with an authenticator on your phone, sign out, sign in again, and land on /finance only after the code. Try a wrong code and confirm you stay on the challenge.

### P6.3 Submit a slip in three screens

Branch: `feat/p6-submit`

Goal: the driver flow that replaces the WhatsApp message.

Why: this is the screen that has to beat one minute and has to keep working when the signal drops. It uses the queue from P4.3 rather than calling fetch itself.

Prompt:

```text
Build /submit as three steps in one route, with the step in component state. Refreshing mid-flow may reset the steps; the QUEUE must not reset if they already pressed Submit. Comment that distinction.

STEP 1 Photo
- Heading "Photograph the slip".
- Primary button "Take photo" using an input accept=image/* capture=environment.
- Secondary button "Choose from gallery" using a separate input accept=image/* WITHOUT capture. Comment why two inputs.
- Preview the compressed image. Buttons "Use this photo" and "Retake".
- Next is disabled until a compressed blob exists.
- Show the compressed size in kilobytes in small text so a driver on a bad signal can see it is small. Do not block on size if compress.ts already enforced 1 MB.

STEP 2 Details
- AmountField autofocused, label "Amount (rand)".
- SegmentedControl Petrol and Diesel. No default. The user must choose. Comment why no default: a silent petrol default would corrupt the totals.
- A disclosure "More details" collapsed by default, containing optional litres, vehicle (select from GET /api/vehicles/active, including "No vehicle"), and slip number.
- Primary "Review". Disabled until amount parses against the shared schema and a fuel type is chosen. Show the schema error under the field.

STEP 3 Check
- Big amount, fuel type, thumbnail, vehicle if any.
- Primary "Submit slip".
- On press: enqueue() THEN navigate the local state to "sending". The queue record exists before the request.
- Sending state: "Sending your slip" and, if offline or the request has not returned in 3 seconds, the sentence "Saved on this phone. You can leave this screen."
- Success: a full screen "Slip sent" with the amount and a button "Send another". This is not a fourth input screen; it replaces the form after success.
- needs_decision: stay on step 3, Banner warning "This looks like a slip you already sent today" listing the match amount and time, buttons "Submit anyway" (sets acknowledgeDuplicate on the same queue record and flushes) and "Discard" (deletes the queue record).
- failed validation: show the message and stay on step 3 with the data intact.

Do not add a fourth data-entry step.
The top of the page shows OfflineBar when relevant.
A count of pending queue items is a small text line "1 slip waiting to send", not a blocking modal.

TESTS
Testing Library with the queue mocked:
- You cannot reach step 2 without a photo.
- You cannot review without an amount and a fuel type.
- Submit calls enqueue once.
- A 409-shaped queue state renders the warning and Submit anyway does not create a new idempotency key (assert the mock was called with the same key).

REASONING TO PRESERVE IN COMMENTS
- WHY no default fuel type.
- WHY enqueue happens before waiting for the network.
- WHY the duplicate warning does not mint a new idempotency key.
```

Check: on your phone, on the local network, submit a slip on Wi-Fi in well under a minute. Then switch the phone to airplane mode, submit another, confirm the "saved on this phone" message, turn the network back on, and see one new slip on the server. Confirm a same-amount second slip shows the warning and does not double-insert until you choose Submit anyway.

### P6.4 My slips

Branch: `feat/p6-my-slips`

Goal: the driver can see that the slip arrived.

Why: without this, drivers resend because they do not trust the app, and finance gets duplicates.

Prompt:

```text
Build /my-slips for drivers.

- Loads GET /api/slips/mine.
- Cards: business date, amount, fuel type, status. Newest first.
- Tap a card opens /my-slips/:id with the photo loaded from the photo endpoint. When the image 403s or the URL expires, show a button "Reload photo" that requests a fresh URL. Do not cache the image in the service worker and do not use a long-lived blob URL after leaving the page; revoke object URLs. The photo URL is a signed remote URL, so an img tag is fine. Add Cache-Control awareness by not storing it in a global variable that survives logout.
- Empty state: "No slips yet" and a button to /submit.
- Error state with retry.
- Loading skeletons, not a blank page.
- Infinite scroll or a "Load more" button that uses nextCursor. Prefer "Load more": it is reliable and keeps the request count obvious. Comment why.
- Logout control in the header. Also a link to submit.

TESTS
- Empty state renders.
- A list of two slips does not show a third from a fixture of another driver (the API already guarantees this; the test uses a mocked API).
- Load more sends the cursor.

REASONING TO PRESERVE IN COMMENTS
- WHY Load more instead of an automatic scroll listener: a buggy observer can page forever and hammer the API.
```

Check: the driver who submitted in P6.3 sees that slip and can open the photo. A second driver account does not see it.

### P6.5 Finance home, slips, review and credit

Branch: `feat/p6-finance`

Goal: the daily finance screen: what was spent, what Engen credit remains, and the queue of new slips.

Why: this replaces adding up WhatsApp. The totals and the remaining credit must be the API strings rendered as-is. Do not parse them with `Number` and add them.

Prompt:

```text
Build the finance area. Roles finance and admin. Plain CSS. Mobile first, and at 768px the totals sit in a row.

/finance
- Three figures, labelled Today, This week, This month, values from GET /api/finance/totals displayed with the exact strings plus an R. If the string is 11249.50 show R 11249.50. Do not run it through a float formatter that can change the cents. A small display helper may insert thousands separators by splitting the string on the decimal point. Comment why the helper is string-based.
- Under them, remaining Engen credit from GET /api/finance/credit/remaining. If baseline is null, show the figure anyway and a Banner: "Record the Engen balance so this remaining credit has a starting point."
- Filters: driver, vehicle, fuel type. Changing a filter refetches. The filter state is in the query string so a refresh keeps it and so a link can be shared inside the company.
- A line "N slips to review" from the unreviewed count, linking to /finance/slips?status=submitted.
- Poll the unreviewed count and the totals every 30 seconds while document.visibilityState is visible, and stop when it is hidden. Comment why polling and why the visibility check.
- Show the window dates in small text, for example "Week of 30 Nov – 6 Dec", from the API windows, so finance can see the week definition.

/finance/slips
- Uses the list endpoint and the same filters, plus status, date range and amount.
- Cards on small screens, table on wide screens, same data.
- Amount search and date search are obvious at the top. This is the "find a slip in 30 seconds" screen: do not hide filters behind a menu on desktop; on mobile put them in a disclosure that is open when any filter is set.
- Each row links to /finance/slips/:id.

/finance/slips/:id
- Photo on top on mobile, beside the fields from 768px up. Reload photo if the image fails.
- Buttons Verify and Query, each 48px. Query asks for an optional note in a modal.
- Correct: a secondary button opening a modal with the editable fields, the current version in a hidden input, and a required reason. On 409 VERSION_CONFLICT, show "Someone else changed this slip. Reload." and do not overwrite the form silently.
- Void: danger button, modal requires a reason, does not close on backdrop click.
- History list under the form, from the slip detail corrections array: time, actor, reason, before and after amounts as strings.
- Status chip that is text, not colour alone.

/finance/credit
- Remaining figure at the top.
- Form: type balance or top-up (segmented), amount, date, note. Short helper text taken from the definition: "A balance is what Engen showed at the start of that day, before that day's fuel. A top-up is money added."
- List of entries with a Void action.
- If the user picks a date more than a year ago, ask them to confirm, matching backdateConfirmed.

SHARED
- Display money only through formatRandString(decimalString). Unit-test that '10.10' becomes 'R 10.10', '0.00' becomes 'R 0.00', and that the function throws if given a number type. The throw is intentional so a future change cannot pass a float quietly.

TESTS
- The helper tests above.
- Finance home renders the three totals from a mocked payload without calling Number on them (spy on Number and assert it was not called with the amount, or simply assert the exact substring).
- The slip detail shows the conflict message on a mocked 409.

REASONING TO PRESERVE IN COMMENTS
- WHY money formatting splits strings.
- WHY the poll pauses on hidden tabs.
- WHY the week dates are shown: so a disagreement about Monday-Sunday is visible instead of silent.
```

Check: on a phone-width browser and a desktop-width browser, load /finance against the seed data. Confirm today, week and month match the API with curl. Open a slip, verify it, correct the amount, and see the today total change by that exact difference. Record the worked credit example if the seed allows, or follow docs/credit.md with three entries, and confirm the remaining figure.

### P6.6 Administration screens

Branch: `feat/p6-admin`

Goal: the admin can add a driver, disable a lost phone, and read the audit log without using an API tool.

Why: F14 and F15. If onboarding is hard, the company will share one password and the audit trail becomes meaningless.

Prompt:

```text
Build admin pages for role admin.

/admin/users
- List with search by name, from the existing endpoint.
- Add user: name, email, optional phone, role. After create, show the one-time password once in a modal with a "Copy" button and the sentence "This password is shown once." Do not put it in the URL or in localStorage.
- Row actions: disable, enable, reset password, reset two-factor, change role. Disable and reset call the API and then tell the admin the person will be signed out within a minute.
- If the API returns the last-admin or self-disable error, show it. Do not hide server errors behind a generic toast only; the text must say what to do ("Choose another admin first").

/admin/vehicles
- Add registration and description. Show the normalised registration the server stored, so the admin sees that spaces were removed.
- Deactivate, not delete. Say "Deactivate" on the button.

/admin/audit
- Filters for action, date range and actor.
- List without IP. A row expands or navigates to the detail which shows before, after, IP and user agent.
- Pretty-print JSON. Do not render HTML inside audit values; text only. Comment why: a slip note must not become stored XSS in the admin page.

HEADER
Show the signed-in name and role, and Log out, on every authenticated page. One header component.

TESTS
- The one-time password view is not rendered on a later visit to the list (it only exists in the create-success state).
- A vehicle registration typed as "ca 123-456" displays the server's normalised value from the mocked response, "CA123-456".
- Audit detail renders a note containing <script> as text. Assert the script does not execute (Testing Library's default escaping, plus a container query that there is no script element).

REASONING TO PRESERVE IN COMMENTS
- WHY the temporary password is shown once and not stored in the page URL.
- WHY audit JSON is text.
```

Check: create a driver, copy the temporary password, sign in as that driver in a private window, change the password, and submit a slip. Disable that driver from the admin window and confirm the driver's next click fails within a minute.

### P6.7 States, keyboard and the home-screen install

Branch: `feat/p6-states`

Goal: every screen tells the truth when it is loading, empty, broken or offline, and the app installs to the phone home screen.

Why: the PRD's ease-of-use bar. A blank white screen during a slow 4G request feels broken and causes a second submission.

Prompt:

```text
Do a pass over every route you have built. Do not restyle from scratch.

FOR EACH ROUTE
- Loading: skeleton on first load. Do not flash a skeleton on a 30 second poll refresh; keep the old numbers and show a subtle "Updated HH:mm" from the last success. Comment why: replacing totals with a skeleton every 30 seconds makes the page unreadable.
- Empty: a sentence that says what to do next.
- Error: the message and a Retry button. If the API returned a requestId, show "Reference" and the id in small text so support can find the log.
- Offline: OfflineBar plus, on finance pages, keep showing the last totals with the label "Showing the last figures from HH:mm". Do not pretend a poll succeeded.

LOGOUT
Clears in-memory session state. Does not delete the pending slip queue: those slips belong to the person who photographed them and still need to upload after they log in again. Comment this. On logout, if the queue is non-empty, confirm: "A slip is still waiting to send. It will send next time you sign in on this phone."

INSTALL
- Manifest start_url remains /submit.
- Add a small, dismissible hint on /submit on mobile when beforeinstallprompt fires, and on iOS when in Safari and not standalone, a one-line "Share, then Add to Home Screen". Remember dismissal in localStorage under a non-sensitive key.
- Confirm the service worker still does not cache /api or signed photo URLs. Add a test or a build-time assertion if the plugin config allows it; otherwise a comment in the config and a manual check step written into docs/pwa.md.

KEYBOARD
- Every page can be completed without a pointer. The three-step submit flow's buttons are real buttons.
- Modal focus returns to the opener on close.

A11Y BASELINE in tests with Testing Library and jest-axe (or vitest-axe) on: login, submit step 2, finance home, slip detail. No serious or critical violations in those four. Fixes belong in this branch.

REASONING TO PRESERVE IN COMMENTS
- WHY poll refresh does not show a skeleton.
- WHY logout does not wipe the queue.
- WHY the iOS hint exists: Chromium's install event does not fire there.
```

Check: run the axe tests. On your phone, install the app to the home screen, open it from the icon, and submit a slip. Turn on airplane mode in the middle of finance home and confirm the last totals stay visible and are labelled as stale.

---

## Phase 7: Prove it is fast, safe, correct and efficient

These prompts do not add driver-facing features. They add the evidence you will need when you defend the design. Each one fails the build when the bar is missed.

Targets, repeated here so the test code has a single source:

| Measure | Target |
| --- | --- |
| Concurrent users | 100 sustained for 10 minutes, spike to 200 |
| Read endpoints | p95 under 300 ms, error rate under 0.1% |
| Upload, server time, 1 MB photo, local or staging network | p95 under 2 seconds |
| Money | exact to the cent against a fixture ledger |
| Data volume for plans and load | 500,000 slips |
| Initial web JS | the P1.4 shell budget; record the number and fail if the shell grows by more than 10 kB gzipped without a written reason in docs/performance.md |
| Accessibility | no serious or critical axe issues on the main screens |
| Security | no open high findings you have not accepted in writing |

### P7.1 Requirement traceability and the correctness suite

Branch: `test/p7-correctness`

Goal: one test file that maps every Must requirement to a test, plus the money and time cases that sit underneath them.

Why: a requirement with no test will regress the week after the pilot, which is when finance is watching.

Prompt:

```text
Create docs/traceability.md and apps/api/test/requirements.trace.test.ts.

The markdown table has one row per ID F1 through F16 and per non-functional row in PRD section 8 (speed, accuracy, time, availability, ease of use, security, privacy, growth). Columns: ID, requirement, test name or "manual", prompt number. Every Must row has an automated test name. Should rows have a test or the words "not in this build" with the reason. Do not mark a Should item as tested if it is not built.

The test file imports those behaviours by calling the real API (supertest plus Testcontainers), not by re-implementing them. It can call into existing tests rather than duplicating long setups, but the names below must exist and run:

- F1 sign in and role on /api/auth/me
- F2 and F3 create slip with a generated jpeg and an amount
- F4 response slipAt is within five seconds of server now, and a payload that includes slipAt is 400
- F6 missing photo, bad amount, duplicate warning
- F11 correction keeps the old amount in audit before, and the total moves by the exact difference
- F12 search by amount and by date
- F14 disable user
- F15 audit row for the create and the correction
- Accuracy: a ledger of 50 slips with awkward cents (0.01, 0.10, 0.20, 10.10, 99999.99) matches SUM in SQL and matches the totals endpoint
- Time: the two UTC instants around the Johannesburg midnight from P5.2
- Privacy: a driver JWT or session cannot read another driver's slip, photo, or the finance totals

Should items F5, F7, F8, F9, F10, F13, F16 each get a test if the feature exists. F7 asserts the outbox row, not the email provider, plus one Mailpit test if the stack is up.

Add a test that fails the suite if a new route is registered without a policy (already built in P3.4); call it from this file so the traceability run exercises it.

REASONING TO PRESERVE IN COMMENTS
- WHY this file exists when other tests already cover the paths: this is the list you run before a release, and the names match the PRD so a reviewer can tick them.
```

Check: `npm test` runs this file green, and docs/traceability.md has no empty Must row.

### P7.2 Concurrency and races

Branch: `test/p7-concurrency`

Goal: the failures that only appear when two people, or two retries, act at once.

Why: the PRD requires the system to handle many users at the same time. Functional tests with one request at a time will not catch double inserts or lost corrections.

Prompt:

```text
Add apps/api/test/concurrency.test.ts. Use the real database. Run enough parallel work to make a race likely, not a token sleep.

CASES
1. 20 parallel creates, same driver, same idempotency key, same bytes: exactly one fuel_slips row, exactly one outbox row.
2. 20 parallel creates, same driver, different keys, different amounts: 20 rows, and the SUM equals the sum of the amounts computed with the Money helper in integer cents.
3. 10 parallel corrections of one slip, all sending the same version, each with a distinct amount: exactly one succeeds, nine return 409, the stored amount equals the successful request, and there is exactly one new slip_corrected audit row from this burst (plus any earlier ones from setup; assert the delta).
4. Two parallel voids with the same version: one succeeds.
5. A create and a totals read at the same time never returns a total that includes a half-written slip. Do this by reading totals inside a transaction isolation you can explain. Practical assertion: every totals response amount is equal to some prefix sum of committed slips, and the final total equals all of them. With READ COMMITTED a SELECT SUM either sees a committed insert or it does not, so the total must always equal a SUM you can recompute afterwards for the ids that existed. Assert no totals response contains a non-numeric value and the final sum matches.
6. Session: 10 parallel logins for one user do not throw and do not leave the account locked if the passwords are correct.

REASONING TO PRESERVE IN COMMENTS
- WHY the unique index is what makes case 1 pass even if the application check races.
- WHY case 3 uses the version predicate and not a transaction around the whole HTTP request from the client.
```

Check: run the file ten times. It must pass ten times. A single failure is a real bug, not a flaky assertion to relax. Fix the product code if it fails.

### P7.3 End-to-end paths

Branch: `test/p7-e2e`

Goal: a browser walks the journeys a person walks.

Why: API tests do not catch a button that submits twice, a form that forgets the idempotency key, or a finance page that adds totals with floating point.

Prompt:

```text
Add Playwright in apps/web/e2e. Configure it to start the API, the web app and to assume docker compose is already up (document the command). Use the dev seed. Workers: 1, so the tests do not fight over the same users. Each test creates its own driver via the admin API so tests can run in parallel later; for now, serial is fine.

JOURNEYS
1. Driver submits petrol, R 250.50, sees Slip sent, sees the card on my slips, opens the photo.
2. The same driver submits R 250.50 again the same day and sees the duplicate warning. Discard leaves the count unchanged. A third submit of a different amount increases the count.
3. Offline: context.setOffline(true), submit, see the saved-on-this-phone message, setOffline(false), wait for the slip to appear in my slips. Assert one row on the API for that idempotency key.
4. Finance logs in, completes MFA with a code produced by otplib in the test (enroll via API in setup and save the secret), opens the dashboard, sees a today total that includes the 250.50 as a string in the page, opens the slip, verifies it.
5. Finance corrects 250.50 to 260.00 with a reason. The today total on the dashboard changes by 9.50. Read both strings and compare using integer cents in the test, not float subtraction.
6. Admin disables the driver. The driver's next navigation shows the sign-in page or a disabled message, and a slip submit returns 401 or 403.
7. Keyboard: the login form and submit step 2 can be completed with keyboard only. Use Playwright's keyboard API.

Shoot a trace on failure and upload it as a CI artifact. Do not use arbitrary waits; wait for the text the user waits for.

Add a mobile project (390x844) and a desktop project (1280x800). Run journeys 1, 2 and 4 in both. The offline journey can be chromium only.

REASONING TO PRESERVE IN COMMENTS
- WHY cents comparison in the test: the test must not hide a float bug by using the same float math as a buggy UI.
- WHY each test creates a user: shared seed users make order-dependent failures.
```

Check: `npx playwright test` is green on mobile and desktop projects. Open the HTML report and confirm the slip photo actually rendered in journey 1.

### P7.4 Speed and load

Branch: `test/p7-load`

Goal: numbers for the targets at the top of Phase 7, on the 500,000-slip database.

Why: a query that is instant on the dev seed can be seconds once the year fills up. You want that surprise now.

Prompt:

```text
Add load tests in tests/load using k6.

DATA
Document the exact commands: migrate, seed-perf 500000, ANALYZE, then k6. Refuse to point the script at a URL containing the word prod or production (a simple guard in the setup).

SCRIPTS
1. tests/load/read.js
   - Login once per VU as a finance user (MFA: provide a TOTP secret to the test via env, generate the code in k6).
   - Each iteration: GET totals, GET slips first page, and one search with a random amount from a small set known to exist. Weights 50/40/10.
   - Scenario sustained: 100 VUs for 10 minutes.
   - Scenario spike: ramp 0 to 200 VUs over 1 minute, hold 2 minutes, ramp down.
   - Thresholds: http_req_failed rate < 0.001, p(95)<300 for the read group. Tag the requests so upload is not mixed into this number.
2. tests/load/upload.js
   - Driver sessions, 20 VUs, 5 minutes.
   - Each iteration posts a 1 MB jpeg (generate once in init and reuse the bytes; vary the idempotency key and the amount).
   - Threshold: p(95)<2000 for the upload request, failure rate < 0.001.
   - This measures server time on a fast network. Comment in the file that the PRD's 10 second figure includes a poor mobile network and is covered by the field check, not by k6.

ASSERTIONS AFTER THE RUN
- A SQL script scripts/load-verify.sql that prints count of slips created during the run (by uploaded_at) and the number of duplicate idempotency keys. The k6 script records keys it sent. Duplicate groups must be zero.
- Write the k6 summary JSON to tests/load/results and add that directory to .gitignore except a results/.gitkeep and a README that says results are local evidence, not committed, because they are large and stale quickly. Commit a short docs/performance.md template the human fills in with the date, the p95, and the machine.

CI
Add a workflow workflow_dispatch only, not on every pull request, named load.yml, that can run against a staging URL from a secret. Pull requests run a shorter smoke: 5 VUs, 30 seconds, against the compose stack, thresholds looser (p95 < 800 ms) so a regression is visible without a 10 minute bill. Call this job load-smoke.

REASONING TO PRESERVE IN COMMENTS
- WHY 500,000 rows when the company has far fewer: the headroom is the test.
- WHY upload VUs are 20 and not 200: 200 simultaneous photo decodes would test sharp's memory, not the driver's reality. Note a separate manual run at 50 if you want a stress ceiling, but do not make 50 the pass bar.
- WHY the smoke job exists on pull requests: so an index drop fails CI without requiring the full 10 minute test.
```

Check: on your machine, after seed-perf, the sustained read test meets p95 under 300 ms and the upload test meets p95 under 2 s. Paste the two summary lines into docs/performance.md. If a threshold fails, fix the query or the index on this branch and re-run. Do not raise the threshold to match a slow result.

### P7.5 Security tests

Branch: `test/p7-security`

Goal: an automated pass over the abuses section 11 is meant to stop, plus a scanner run you can repeat.

Why: role checks and helmet headers rot. A new route gets added without a policy, or a photo URL leaks. These tests are the alarm.

Prompt:

```text
Add apps/api/test/security.test.ts and docs/security-tests.md.

AUTOMATED
1. IDOR matrix: driver A, using the API, cannot read driver B's slip, photo URL, correction history or export. Expect 404 on the slip and photo, 403 on finance routes. Assert the photo bucket received no GetObject from that attempt (no signed URL in the body).
2. Upload attacks, each must be 4xx and leave no fuel_slips row and no new object:
   - HTML file named slip.jpg
   - SVG with a script tag
   - file with a double extension slip.jpg.html
   - 9 MB buffer
   - a tiny file that declares image/jpeg but is not
   - filename ../../etc/passwd.jpg (the stored key must not contain the original name; assert by listing the object's key from the database)
3. Search and filter strings containing quotes, semicolons and SQL comments return 200 with a normal empty or filtered list, never 500.
4. Mass assignment: login body with an extra role field is rejected or ignored and does not change the user's role. Slip payload with driverId, slipAt or status is 400.
5. Session cookie on a production-config test app has httpOnly, sameSite lax, and secure when NODE_ENV=production. You can boot createApp with a test config for this.
6. Cross-origin POST still 403 (from P3.6). Include it here so the security suite stands alone.
7. A finance route without the MFA flag on the session returns 403 MFA_ENROLMENT_REQUIRED or the challenge error, and returns no slip data in the body.
8. Rate limit: the login limit still trips. Do not weaken it to make the test fast; use the smallest window the implementation allows via config, and set that config only in the test.
9. Export formula injection, if not already covered, is called from this file.
10. Log redaction: hit login with a wrong password while capturing pino output. The log line must not contain the password string. Use a password that would not appear by coincidence, 24 random characters.
11. Audit redaction on read, already tested, call it from this suite.
12. Signed URL expiry: a URL minted with a 1 second lifetime fails after a short wait.
13. Dependency review: npm audit --audit-level=high fails the script. Add an npm script test:security that runs the vitest file and npm audit. Document that transitive highs are fixed or written up in docs/security-tests.md with the advisory id and why it cannot be exploited here. An unexplained high is a failure.

ZAP
docs/security-tests.md includes the exact Docker command to run OWASP ZAP baseline against the local web origin, with the API excluded from being spidered into logout loops if needed. Commit a zap config that ignores the rules you have accepted, with a sentence each. Do not ignore high-risk rules by default. The scan is something the human runs before pilot and before production, and in CI weekly as workflow_dispatch or a schedule, never against production. Add .github/workflows/zap.yml workflow_dispatch with the target URL from an input, defaulting to a staging secret.

REASONING TO PRESERVE IN COMMENTS
- WHY 404 on another driver's slip.
- WHY the stored object key is server-generated.
- WHY ZAP does not run against production from this repo's default button: the scanner is noisy and the production environment needs a named person to approve a test window.
```

Check: `npm run test:security` is green. Run the ZAP baseline locally and attach the report summary to the pull request. Fix any high alert in this branch.

### P7.6 Efficiency of queries, bundles and images

Branch: `test/p7-efficiency`

Goal: the system does a small amount of work per request, on purpose.

Why: speed tests say the system was fast today. Efficiency tests say why, and they fail when a future change adds a query per row or a megabyte of JavaScript.

Prompt:

```text
Add three checks.

1. QUERY SHAPE
Extend the test pool wrapper to count queries per request in tests.
Assert:
- GET /api/finance/totals issues at most 2 queries (session lookup plus the sum, or session cache plus the sum).
- GET /api/finance/slips for a page of 20 issues at most 3.
- POST /api/slips happy path issues a bounded count you record in a comment (validate, duplicate check, insert transaction). Fail if it grows by more than 2 over that recorded number without updating the comment and the reason.
- No request in this test file runs more than 15 queries.

2. PLANS ON THE LARGE SET
Add scripts/explain.ts that connects using DATABASE_URL, runs EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) for the totals query, the driver list, the finance list, the amount search and the unreviewed count, and exits 1 if the plan text contains 'Seq Scan on fuel_slips'. It prints the plans either way. Document that it expects the perf seed. This script is manual and part of load.yml after the smoke seed, not part of unit tests.

3. WEB WEIGHT
- Add a budget check script scripts/check-bundle.mjs that reads the Vite build stats and fails if the entry chunk gzipped size exceeds the number written in docs/performance.md. On first run, write the current entry size into that doc as the baseline if it is under 30 kB gzipped for your own app code. React's vendor chunk is recorded separately and is not in the 30 kB figure; record both.
- Fail if any chunk imports from the API server package.
- Confirm source maps are uploaded to Sentry only in production builds and are not served as public static files. Comment the config.

4. IMAGE WORK
Add a unit test that a 4000px jpeg comes out at or under 1.2 MB and within 1600px on the long side, and that processPhoto on a 1 MB image finishes under 500 ms on the developer machine. If the CI machine is slower, set the time limit to 1500 ms in CI via an env flag and comment why the local bar is tighter.

REASONING TO PRESERVE IN COMMENTS
- WHY a query-count budget as well as a time budget: time can pass on a fast laptop while the query count is already unsuitable for 500,000 rows.
- WHY vendor JS is recorded separately from app JS: you cannot shrink React by rewriting a button, and pretending otherwise hides real regressions in your code.
```

Check: bundle script passes, query-count tests pass, and `scripts/explain.ts` against the perf database prints plans with index scans only. Put the plan summaries in the PR.

### P7.7 Accessibility and the one-minute field check

Branch: `test/p7-a11y`

Goal: a driver can finish the job with a phone, in sunlight, one-handed, and a keyboard user can finish it too.

Why: the PRD's ease target is a requirement, not a coat of paint. Automated axe tests do not catch a 20px tap target that axe missed, so the prompt includes a measured manual script.

Prompt:

```text
1. Extend axe coverage to every route, rendered with mocked session state for each role: login, change password, mfa, submit (all three steps), my slips, finance home, finance slip detail, credit, admin users, audit. Fail on serious and critical. Also fail if a form field has no accessible name.

2. Add a small script or test that reads the built CSS is unnecessary; instead, add Testing Library assertions that the primary button and the fuel control have a class that resolves, and add a comment listing the manual measurements below. Enforce the token: grep is the wrong tool. In the component CSS, the primary button uses var(--touch-target) for min-height. Add a unit test that tokens.css contains --touch-target: 48px so nobody lowers it quietly.

3. Write docs/field-check.md with a script the human runs on a real phone before pilot:
   - Install to home screen on one Android and one iPhone.
   - New driver, first login, change password, submit a slip while timing. Pass if under 60 seconds after the photo is in hand. Record the time.
   - Repeat on a 4G connection, not office Wi-Fi. Pass if the submit request completes under 10 seconds for the compressed photo. Record the time.
   - Open finance home on 4G. Pass if the totals are visible under 2 seconds after the tap. Record the time.
   - Find a slip by amount. Pass if under 30 seconds.
   - Turn on a screen reader (VoiceOver or TalkBack) and confirm the amount field and the fuel control are announced.
   - Increase the phone font size to the largest setting and confirm step 2 does not overlap or clip the amount.

4. Colour contrast: the token colours must meet WCAG AA for text. Add a comment in tokens.css with the contrast ratios you checked and the tool you used. If a token fails, change the token, not the check.

REASONING TO PRESERVE IN COMMENTS
- WHY a field script exists beside axe: timing and sunlight and a real camera are not in jsdom.
```

Check: axe tests green. Complete docs/field-check.md on at least one phone and write the four timings into the doc. If a timing misses, fix the flow in this branch and time it again.

### P7.8 Resilience, backups and a bad network

Branch: `test/p7-resilience`

Goal: a failure of mail, a blip in the database, or a half-uploaded photo does not lose money or double-count it.

Why: availability in the PRD is a target, and the specific promise to the business is "no lost slips".

Prompt:

```text
Add tests and a restore drill.

AUTOMATED
1. Mailpit stopped (or the SMTP port set to a closed port): POST /api/slips still returns 201, the row exists, the outbox row is pending, and the API responds to GET /healthz immediately. The test must time the request and fail if the create waits on SMTP. A generous bound is 2 seconds when the database is local. Comment why this bound is about not contacting SMTP, not about photo processing time; use a tiny image.
2. Kill the database connection during a correction (close the pool or use a query that aborts): no partial update. The version and the amount stay at the old values together. Easiest rigorous approach: in a transaction test, throw after the slip update and before the audit insert, and assert the amount change rolled back. That is a test of withTransaction, pointed at this business operation.
3. Idempotent replay does not create a second outbox row.
4. Worker crash mid-batch: mark a row by holding it, stop the process, start again, and assert the email is sent once. You can simulate this by claiming a row and releasing the lock, then running the worker; combined with the SKIP LOCKED test from P5.1, add a test that a row left in pending is picked up.
5. Disk-full style failure on storage: make putPrivateObject throw and assert the API returns 5xx and there is no fuel_slips row for that idempotency key.

RESTORE DRILL, documented and scripted
- docs/restore-drill.md with the commands you actually run locally:
  - pg_dump the dev database after creating a known slip of R 123.45
  - drop the database and restore
  - assert the slip and its amount are present
  - copy one object out of MinIO, delete it, restore from the versioned object if versioning is on, or from the file you copied
- Add scripts/restore-drill.ps1 and a note for bash if you write a shell script. The script may be local-only.
- Record the date of the last drill at the bottom of the doc. The PRD asks for a restore test every quarter once live; this prompt is the first one, before go-live.

CHAOS ON THE NETWORK, optional but scripted
- docs/restore-drill.md includes a toxiproxy or manual method: add 500 ms latency and 10% packet drop between the phone and the API, submit one slip, and confirm exactly one row. If toxiproxy is not installed, the Playwright offline test remains the automated stand-in and the packet-loss run is manual before pilot.

REASONING TO PRESERVE IN COMMENTS
- WHY the slip transaction does not include the SMTP call.
- WHY restore is rehearsed before go-live: a backup that has never been restored is a hope, not a backup.
```

Check: the automated tests pass. Run the restore drill once and write the date and the result into docs/restore-drill.md.

### P7.9 Make the gates mandatory

Branch: `ci/p7-gates`

Goal: main cannot move forward with a red correctness, security, or efficiency check.

Why: a test nobody is forced to run will be skipped on the Friday before the pilot.

Prompt:

```text
Update .github/workflows/ci.yml.

JOBS, all required for the branch protection description in the PR
- ci: already present (lint, typecheck, unit and integration tests, build).
- e2e: Playwright journeys, on pull_request. Upload the report on failure.
- security: npm run test:security.
- bundle: the bundle budget script after the web build.
Keep load-smoke and zap as the separate workflows from their prompts.

Add a short docs/ci.md that lists every workflow, what failure means, and which ones block main.

Update the pull request template checkboxes with: traceability updated if a requirement changed, bundle budget considered, no new sequential scan, security tests still cover any new route.

Do not weaken a threshold in this prompt. If something is red, fix the cause.

REASONING TO PRESERVE IN COMMENTS in the workflow yaml
- WHY e2e is a separate job: it is slower, and a lint failure should not wait for browsers.
- WHY permissions stay contents: read except where a job must upload artifacts, and that permission is on the job, not the whole workflow.
```

Check: open a pull request. All required jobs go green. Temporarily break a totals assertion on the branch, see CI go red, revert that commit, see CI go green. Add the job names to the branch protection required checks.

---

## Phase 8: Ship it, watch it, hand it over

Version 1 is small, and the running budget in the PRD is about R800 a month. The deployment has to fit that budget as well as the security rules. A design that is safer on paper but costs several thousand rand a month will not be approved.

### Design decisions and their reasons

| Decision | Reason |
| --- | --- |
| Region af-south-1 only | POPIA is simpler if the slips and the database stay in South Africa. The PRD asks for this. |
| One small compute instance plus managed PostgreSQL, not a large container cluster | The monthly figure in section 13 fits a small API server, RDS db.t4g.micro, S3 and a few emails. A load balancer plus multi-task containers can exceed the budget before the first driver logs in. Write the actual prices into the PR before you apply anything. |
| TLS at Caddy or the platform's HTTPS endpoint, HTTP redirected | Section 11: encryption in transit. Secure cookies require it. |
| The database is not reachable from the internet | A public RDS endpoint with a password is how small systems get ransomwared. The API talks to it on the private network. |
| Production deploys are manual approvals | The GitHub environment from Step A. Staging can deploy on merge to main. |
| Retention does not hard-delete | The PRD forbids hard delete and also asks for a retention period. Until the Information Officer decides, the job only reports what would expire. It does not destroy rows. |
| Sentry gets errors, not slip photos and not emails | Monitoring must not become a second copy of the personal data. |

### P8.1 Production image

Branch: `chore/p8-docker`

Goal: one image for the API and the worker, built repeatably, running as a non-root user.

Why: the thing you tested has to be the thing you deploy. Building on the server by pulling source and running npm install will not be reproducible, and it needs build tools you should not leave on a production machine.

Prompt:

```text
Add a multi-stage Dockerfile for the API and worker.

- Stage deps: install workspace dependencies with npm ci.
- Stage build: compile TypeScript for apps/api and packages/shared.
- Stage run: node alpine or debian slim matching what sharp needs. Install only the production dependencies and the sharp runtime. Copy the compiled JS.
- User node, not root. Comment why.
- No .env file in the image. Configuration is injected at run time.
- A HEALTHCHECK hitting /healthz.
- docker-compose.prod.yml is an example for a single host: caddy, api, worker, and NOT a local postgres (production uses RDS). Do include a comment that this file is a template and secrets come from the environment, not from a committed file.
- Caddyfile: redirect HTTP to HTTPS, reverse_proxy the API, and also serve the built web app as static files from the same origin. Same origin is required so the session cookie stays simple. Comment why you are not hosting the site on a different domain.
- The web app is built with the API origin as same-origin relative /api. No CORS.
- .dockerignore excludes node_modules, tests, .env, docs, the perf results and git.

Add npm script docker:build.

A test is awkward here. Instead add a CI job that builds the image on pull requests which touch the Dockerfile, and runs it with a test DATABASE_URL long enough to curl /healthz. If that is too heavy for every PR, make the job path-filtered.

REASONING TO PRESERVE IN COMMENTS
- WHY multi-stage: the compiler and the tests do not belong in the running image.
- WHY one origin.
- WHY non-root.
```

Check: the image builds, the container starts against the compose Postgres, `/healthz` returns 200, and the process user is not root (`docker top`).

### P8.2 Cape Town infrastructure that fits the budget

Branch: `chore/p8-aws`

Goal: a written, reviewable definition of the production accounts and network, with prices checked against the PRD.

Why: POPIA, encryption at rest, and backups are not features you add in the application code. They are properties of the bucket and the database. They also cost money, and section 13 gave management a number.

Prompt:

```text
Create infra/README.md and a Terraform or AWS CDK project under infra/ that describes, and does not casually apply, the following. Default the tool to Terraform if nothing is chosen. Every resource has a one-line comment or description saying why it exists.

REGION af-south-1 for all of it.

NETWORK
- A VPC with private subnets for the database and, if the compute allows it, private subnets for the API.
- RDS PostgreSQL 16, db.t4g.micro to start, storage encrypted, automated backups retained 7 days, deletion protection on, not publicly accessible, SSL required. Parameter group: statement_timeout and a connection limit appropriate to the instance size. Comment the sizes.
- Application database user fuel_app and a migrator user, matching P2.1. Passwords generated and stored in AWS Secrets Manager, not in Terraform state if you can avoid it; if they land in state, say so loudly in the README and restrict state access. Prefer RDS-managed secret.

STORAGE
- One S3 bucket, Block Public Access fully on, versioning on, default encryption on, a bucket policy denying non-TLS and denying public principals, lifecycle: current objects stay, noncurrent versions expire after 90 days. Comment the 90 days: versioning without an expiry grows forever and the budget is small, while 90 days still covers a mistaken overwrite.

COMPUTE
- Recommend in the README, and encode, the budget-fitting option: one t4g.small (or the current equivalent) in a private or public subnet as you justify, running the Docker image, with Caddy obtaining a certificate for the domain. Security group: 443 and 80 from the internet, 5432 only from the instance security group to RDS, no SSH from the world. Access for you is SSM Session Manager, not an open port 22. Comment why SSM.
- Also describe, but do not enable, the more expensive option (load balancer plus two tasks) and put today's prices next to both, in rand, using the rate in the README variable usd_zar. Tell the reader to check the prices before apply. If the small option cannot meet the load-test target, the README must say the upgrade path. Do not silently pick the expensive one.

EMAIL
- SES in af-south-1, domain identity, and a note that production stays in sandbox until the mailbox is verified and you have requested production access. The app's EMAIL_PROVIDER switches to ses with the same EmailSender interface.

DNS AND TLS
- A record to the instance, documented. TLS via Caddy.

GITHUB
- An OIDC role for GitHub Actions to deploy, scoped to this account and this repo, rather than a long-lived access key. Comment why.

DO NOT
- Do not run terraform apply from this prompt.
- Do not put real account numbers, real domains' secrets, or real keys in the files. Use placeholders and variables.
- Do not create a publicly accessible database "just for now".

Also write docs/popia-hosting.md: where each datastore lives (region), what personal data it holds (name, work email, phone, slip photo, IP in the audit log), and the retention placeholder of RETENTION_YEARS. Mark it "draft for the Information Officer" at the top.

REASONING TO PRESERVE IN COMMENTS
- WHY the database has no public IP.
- WHY OIDC for deploys.
- WHY version expiry at 90 days.
- WHY one small instance first: quote the PRD monthly budget and the duty to re-measure price before apply.
```

Check: `terraform validate` (or the CDK synth equivalent) succeeds. The README has two priced options and a recommendation. No secret values are in the diff. Read the diff yourself before you ever apply it.

### P8.3 Logs, errors and backups you can trust

Branch: `chore/p8-observe`

Goal: when something breaks in the pilot, you can see it the same day, and you can rebuild the data.

Why: the PRD names Sentry and daily backups. A page that is down for a morning will send every driver back to WhatsApp, and they may not return.

Prompt:

```text
1. Sentry in the API and the worker, using SENTRY_DSN from config, no-op when the DSN is empty so local dev stays quiet.
   - Send unhandled errors and the existing 500 path.
   - beforeSend: delete request bodies, cookies, authorization headers, and any field named password, photo, email or token. You may keep the request id, the route template (not the raw slip id if you consider it sensitive; keeping the slip id is acceptable and useful — keep it), and the user id. Do not send the user's email as the Sentry user. Use the internal uuid.
   - Comment each stripped field.
2. The web app reports render errors from an error boundary to Sentry with the same scrubbing. Do not initialise Sentry when the DSN is absent. Source maps as decided in P7.6.
3. A /readyz failure is the signal the host should use to restart the process. Document in docs/runbooks.md (create it) the exact health URLs.
4. Backups:
   - RDS automated backups are the primary database backup. Document restore steps for RDS in docs/runbooks.md, including "how to restore to a new instance and point the app at it", not only "click restore".
   - A weekly GitHub Action or a documented AWS Backup rule that runs pg_dump to the private bucket prefix backups/ with encryption, retained 30 days, if you want a copy you can pull without the RDS console. If the RDS retention is enough, say so and do not build a second system for the sake of it. Pick one extra copy only if the README justifies it. Preferred for version 1: RDS automated backups plus the quarterly restore drill, and no second pipeline until the first drill has succeeded.
5. Uptime: a simple external check, even a GitHub scheduled workflow that curls https://your-domain/healthz every 15 minutes and fails the run, which emails you. Document it. Do not buy a monitoring suite.
6. Log retention on the instance: pino JSON to stdout, the platform keeps them, and the log config still redacts. Add a test if not already present that a slip create log line does not contain the photo checksum only — checksums are fine — and does not contain the multipart body.

REASONING TO PRESERVE IN COMMENTS
- WHY Sentry does not get the email address.
- WHY one backup system, rehearsed, beats two that nobody has restored.
```

Check: trigger a deliberate 500 in local dev with a DSN unset and confirm the process stays up and the response still hides the stack. With a Sentry test DSN, confirm the event arrives and the email field is absent. Walk through the RDS restore section of the runbook and fix any step that does not match the Terraform you wrote.

### P8.4 Retention, privacy and the audit export for the Information Officer

Branch: `chore/p8-popia`

Goal: the system collects only what the PRD allows, says so in one place, and can produce a person's records if the company is asked.

Why: section 11 and section 4 of the privacy row. You are not the Information Officer, so the software should make the right behaviour easy and should not invent a deletion policy nobody has signed.

Prompt:

```text
1. docs/popia.md, written in plain language, draft, for the Information Officer. Cover:
   - purpose of the system
   - what is collected: name, work email, optional work phone, role, vehicle registration, slip photo, amount, litres, slip number, audit IP and user agent
   - what is not collected: home address, ID number, bank details, GPS (stripped)
   - who can see it: driver (own slips), finance, admin
   - where it is stored: region, from the hosting doc
   - retention: RETENTION_YEARS placeholder, default 5, and the statement that rows are not destroyed automatically
   - how to disable a leaver: admin disables the user, sessions end, slips remain because they are financial records
   - how to answer a request for a person's data: the export below

2. An admin-only endpoint POST /api/admin/users/:id/data-export that writes a JSON file of the user, their slips (without photo bytes; with photo keys listed), and their audit actions as actor. It does not include other people's data. Audit the export. Test that a driver cannot call it and that driver B's slips are absent from driver A's export.

3. A script scripts/retention-report.ts that prints how many slips have business_date older than RETENTION_YEARS. It deletes nothing. It refuses to run if a flag --delete is passed, with the message "Deletion is not implemented. The Information Officer has not approved a destruction process." Comment why the flag exists only to fail: so a later well-meaning change is a conscious edit, not an accidental argument.

4. Confirm the sign-up path does not exist and say that in the doc. Users are created by an admin.

REASONING TO PRESERVE IN COMMENTS
- WHY disabling a user does not delete their slips: the fuel was bought and finance has to reconcile it next year.
- WHY the retention script cannot delete.
```

Check: the data-export test passes. Run the retention report against the perf database and confirm it only prints counts.

### P8.5 Staging, then production

Branch: `chore/p8-deploy`

Goal: merging to main can update staging by itself, and production moves only when the named reviewer approves.

Why: the pilot should not run on your laptop, and a bad deploy should not be one command away from the only copy of the data.

Prompt:

```text
Add .github/workflows/deploy.yml.

- On push to main: deploy to the staging environment.
- workflow_dispatch with an input environment = staging or production.
- The production job uses environment: production so GitHub's required reviewer, set up on day one, actually stops the run.
- Authenticate with the OIDC role from P8.2. No static AWS keys in the workflow.
- Steps: build the web app, build and push the image to ECR in af-south-1, run database migrations as the migrator user against that environment, then restart the API and the worker.
- Migrations run BEFORE the new code starts serving. If the migration fails, do not restart. Comment why this order: the previous version keeps serving, and a failed migration is easier to recover than a new version that crashes on every request.
- The migration user is not the application user.
- After restart, curl /readyz and fail the job if it is not 200 within two minutes.
- Smoke: a k6 or curl script logs in as a staging test finance user (secret) and fetches totals. Do not use a real employee's password. The staging seed is fake.
- Rollback is documented in docs/runbooks.md: redeploy the previous image tag, and a rule for when you instead restore the database (only if the migration destroyed data, which it should not, because migrations are backward compatible for one release: no column drop in the same release that stops reading it). Add that compatibility rule as a comment in the migrator README.

Do not store the staging URL's credentials in the repository.

REASONING TO PRESERVE IN COMMENTS
- WHY migrate then restart.
- WHY backward compatible migrations.
- WHY production is a protected environment.
```

Check: a push to a non-production trial, or a dispatch to staging, ends with `/readyz` green. Confirm from the GitHub UI that production shows "waiting for review" and does not continue on its own. Do not approve it until P8.7 is done.

### P8.6 Runbooks and the one-page training

Branch: `docs/p8-runbooks`

Goal: the person who owns the system after launch can disable a phone, restore a backup, and explain a mismatch without reading the source.

Why: the PRD asks for a named owner. If the knowledge stays in Cursor's chat history, the company does not have a system, it has a dependency on you being online.

Prompt:

```text
Write these in plain language, short enough to use during an incident. No marketing tone.

docs/runbooks.md sections:
- The site is down: check /healthz, /readyz, the instance, RDS, the recent deploy. How to roll back the image.
- Drivers cannot sign in: lock-out, disabled user, clock skew for TOTP (the 1-step window), how to reset MFA and a password.
- A phone was lost: disable the user, confirm sessions died, issue a new account or re-enable after they have the phone. State that photos are not on the phone once sent.
- Finance says the total is wrong: compare the totals endpoint to the export totals block, check the week dates shown on the dashboard, check for voided slips, check the business date of a slip around midnight, check for an unacknowledged duplicate. Include the midnight examples from the tests in plain dates.
- Engen statement does not match: open remaining credit, confirm whether the baseline was a start-of-day balance, look for slips still in Queried, look for a top-up dated on the wrong day. Do not tell them to edit the database.
- Mail stopped: where to see failed outbox rows, how to set them back to pending after fixing SES. Give the SQL, parameterised and obvious, and say it is run as an admin database task, not from the app.
- Restore: point at the drill doc and the RDS steps.
- Suspected leaked password or secret: rotate SESSION_SECRET (this logs everyone out — say so), rotate the TOTP encryption key only with a re-encrypt plan (if you do not have a re-encrypt tool, say that rotating it invalidates enrolled MFA and the admin must reset 2FA — that is acceptable and must be stated), rotate S3 and database passwords.

docs/training-driver.md: one page, five steps, screenshots described but not required. What to do if you see "saved on this phone". What a duplicate warning means.

docs/training-finance.md: one page. How to read today / week / month, how to record a balance versus a top-up, how to verify, query, correct and void, how to export, and what not to do (do not add the column up in Excel and treat that as more correct than the totals block).

REASONING TO PRESERVE IN COMMENTS
These are documents, so put a line at the top of each: who it is for, and that the figures in the product come from the database sums, not from the spreadsheet.
```

Check: read the finance training once and follow it against staging without asking a developer a question. Every time you have to ask, add the missing sentence to the doc.

### P8.7 The go-live security gate

Branch: `chore/p8-go-live-gate`

Goal: a written yes or no before real driver data is entered.

Why: section 11 asks for a security review before go-live, and section 13 budgets for one. Even if that review is you plus a colleague and not an outside firm, it should be a checklist with evidence, not a feeling.

Prompt:

```text
Create docs/go-live-gate.md as a checklist. Each line has space for the evidence link (a CI run, a ZAP report, a screenshot of an AWS setting) and a pass/fail. Do not tick the boxes in the repository with fake passes. Leave them unticked.

ITEMS
- Branch protection on main with the CI jobs from P7.9 required
- Secret scanning and Dependabot on
- npm audit high: clean or each item accepted in docs/security-tests.md
- ZAP baseline against staging: no unexplained highs
- Authorisation matrix test green
- IDOR tests green
- Upload attack tests green
- S3 Block Public Access on, versioning on, encryption on, no public policy (console screenshot or CLI output pasted into the PR, not into the public doc if the bucket name should stay quiet — put the evidence in the private PR)
- RDS not public, encrypted, backups on, deletion protection on
- TLS on the real domain, HTTP redirects, cookie Secure in production (inspect a real staging cookie)
- MFA enforced for finance and admin (attempt a finance route without it)
- Session ends when a user is disabled (timed, under one minute)
- Photos: EXIF GPS stripped (re-run the unit test and note the CI link), signed URL expires
- Audit log receives login, create, photo view, correction, export
- Restore drill date in docs/restore-drill.md is within the last 30 days
- Load smoke green, and the full read test at 100 users has a recorded p95 in docs/performance.md
- Field check timings filled in
- Information Officer draft sent (popia.md), even if not yet signed: record the date you sent it
- Production GitHub environment requires a reviewer
- A named system owner
- Staging contains only fake data

Add a final line: "Production deploy is allowed only when every Must line is pass."

Do not implement new product features in this branch.
```

Check: you can point at evidence for each line, or you have a short list of what is still open. Do not dispatch the production deploy while any Must line is open.

### P8.8 Pilot

Branch: `docs/p8-pilot`

Goal: a small group uses the system next to WhatsApp, and you fix what they actually hit.

Why: the PRD's pilot exists to find the problems that a test suite cannot, especially "drivers will not bother" and "finance does not trust the total".

Prompt:

```text
Write docs/pilot.md. Do not add a feature-flag framework. The pilot is enforced by creating accounts only for the named drivers and the finance owner. Everyone else is not in the system yet, so they keep using WhatsApp. Comment in the doc why you are not building flags: an account list is easier to explain and harder to get wrong.

THE PLAN
- Length: two weeks, matching the PRD.
- Who: the finance owner and the drivers management named. Record the count, not the people's names, in the doc if this file will be in a repo others clone. Keep the name list outside git, in a private place. The doc should say "the name list lives with the system owner, not in git".
- Week definition and the credit definition: finance owner signs the two paragraphs in docs/credit.md and the WEEK_STARTS_ON value by replying in email. Paste the chosen values into the doc.
- Each pilot day, finance exports or reads the totals and writes one line: date, system total, what they would have added from WhatsApp, difference, notes. Provide a table template.
- Drivers are told WhatsApp is still available so a failed upload is not a reason to hide a slip. They also log "I used WhatsApp because..." so you hear the reason.
- Success for the pilot, taken from PRD section 3: every pilot refuel is in the system by the next morning, a slip submits in under a minute, finance can find a slip in under 30 seconds, and the system total matches a hand check of the same rows to the cent (not a match to Engen yet; a match to itself).
- Defects become GitHub issues labelled pilot, with the F-number if one applies. Fix them on new branches using the same prompt rules. Do not patch production by hand.
- Rollback of the pilot is: drivers return to WhatsApp only. Do not delete the slips.

Also add a feedback note the owner can send, five questions: could you submit at the pump, did a slip stay stuck on the phone, did the duplicate warning make sense, did any total look wrong, what would send you back to WhatsApp.

REASONING TO PRESERVE IN COMMENTS
This is a document. The reason to keep WhatsApp running is in the risk table: resistance and lost slips during change. Say that in the doc.
```

Check: the finance owner can follow the daily table without you sitting next to them. At the end of the pilot, the table has a row for every day and the differences are explained.

### P8.9 Rollout and the first month

Branch: `docs/p8-rollout`

Goal: the last step in the PRD. All drivers move over, WhatsApp stops being the record, and the first month is checked against Engen.

Why: a pilot that never ends is the old process plus a new one, which is more work, not less.

Prompt:

```text
Write docs/rollout.md as the last operational step. No new application features unless the pilot issues require them, and those are separate branches.

SEQUENCE
1. Close every pilot issue labelled Must-fix, or write down why it can wait, with the owner's name.
2. Re-run the go-live gate. Production deploy only if it passes.
3. Create an account for every driver and vehicle. The admin does this in the UI. There is no shared password. Each driver changes their password on first login.
4. A 30-minute training using docs/training-driver.md and docs/training-finance.md. Record the date.
5. For one week, drivers use the system and may still post on WhatsApp. Finance notes any slip that appears in only one place.
6. Switch criterion, from PRD section 3: for that week, every refuel you know about is in the system, and the system total matches a hand count of those slips to the cent. When that is true, the owner tells the group that WhatsApp is no longer the record. Do not delete the WhatsApp history; the company may need it for the overlap period. Say that.
7. First month review, a template in the same doc:
   - slips in the system
   - system month total
   - Engen statement total
   - difference, and the slips or credit entries that explain it
   - submissions that needed a retry
   - median or typical time to submit, from asking drivers, plus the field-check numbers
   - time finance spent adding slips by hand (target: near zero)
   - any unauthorised access found in the audit log (target: none)
   - uptime incidents
   - decision: keep, change a setting (week start, retention), or open a version 2 issue (OCR, Engen feed, WhatsApp bot — all explicitly out of version 1)

8. The owner diaries the next restore drill three months out, and a monthly look at failed outbox rows and locked accounts.

End the document with: version 1 is complete when step 7 has been filled in once, not when the code is merged.
```

Check: this is the last prompt. It is done when the first month review template has been filled in with real figures, the WhatsApp group is no longer how slips are recorded, and the difference against Engen is either zero or explained slip by slip.

---

## Appendix: where each requirement is built and proved

| ID | Built | Proved |
| --- | --- | --- |
| F1 | P3 | P7.1, P7.3 |
| F2 | P4.1, P6.3 | P7.1, P7.3, field check |
| F3 | P4.2, P6.3 | P7.1 |
| F4 | P4.2 | P7.1 |
| F5 | P4.2, P6.3 | P7.1 |
| F6 | P4.2, P6.3 | P7.1, P7.3 |
| F7 | P5.1 | P7.1, P7.8 |
| F8 | P5.2, P6.5 | P7.1, P7.4 |
| F9 | P5.3, P6.5 | P7.1, worked example |
| F10 | P5.4, P6.5 | P7.3 |
| F11 | P5.4 | P7.1, P7.2 |
| F12 | P5.5, P6.5 | P7.1, field check |
| F13 | P5.6 | P7.1, P7.5 |
| F14 | P3.5, P6.6 | P7.1, P7.3 |
| F15 | P3 onward, P5.7 | P7.1, P7.5 |
| F16 | P4.3, P6.3 | P7.3, P7.8 |
| Exact money | P2, P5.2 | P7.1, P7.2 |
| SAST business day | P2.1, P5.2 | P7.1 |
| Speed | P5 indexes, P6 bundle | P7.4, P7.6, field check |
| Many users at once | P4.2 constraints, pool | P7.2, P7.4 |
| Security and POPIA | P3, P4, P8 | P7.5, P8.4, P8.7 |
| Easy enough to replace WhatsApp | P6 | P7.3, P7.7, P8.8, P8.9 |

## Appendix: order, if you only remember one list

1. P4.1 photos
2. P4.2 create slip
3. P4.3 phone queue
4. P4.4 my slips API
5. P5.1 mail worker
6. P5.2 totals
7. P5.3 credit
8. P5.4 review and correct
9. P5.5 search
10. P5.6 export
11. P5.7 audit reader
12. P6.1 components
13. P6.2 sign-in screens
14. P6.3 three-screen submit
15. P6.4 my slips page
16. P6.5 finance pages
17. P6.6 admin pages
18. P6.7 empty, error, offline, install
19. P7.1 traceability
20. P7.2 concurrency
21. P7.3 browser journeys
22. P7.4 load
23. P7.5 security
24. P7.6 efficiency
25. P7.7 accessibility and field timing
26. P7.8 restore and failure
27. P7.9 CI gates
28. P8.1 image
29. P8.2 Cape Town infrastructure
30. P8.3 monitoring and backups
31. P8.4 privacy
32. P8.5 deploy pipeline
33. P8.6 runbooks and training
34. P8.7 go-live checklist with evidence
35. P8.8 pilot beside WhatsApp
36. P8.9 full rollout and the first month against Engen

Stop at the end of a phase and use the system yourself before you start the next one. Phase 4 should feel fast on your phone before you build finance. Phase 7 should be green before you put real names in a production database.
