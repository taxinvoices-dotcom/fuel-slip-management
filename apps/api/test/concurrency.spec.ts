import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { parseMoney } from '@fsms/shared';
import { Pool } from 'pg';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import {
  SCALE_UPLOAD_DEADLINE_MS,
  fetchWithTimeout,
  uploadRetryDelayMs,
  uploadShouldRetry,
} from './scale-http.ts';

const PASSWORD = 'scale-check-password';
const WRONG_PASSWORD = 'wrong-password-value';
const ORIGIN = process.env.SCALE_APP_ORIGIN ?? 'http://127.0.0.1:8088';
const PROXY = process.env.SCALE_PROXY_URL ?? 'http://127.0.0.1:8088';
const API_A = process.env.SCALE_API_A_URL ?? 'http://127.0.0.1:3111';
const API_B = process.env.SCALE_API_B_URL ?? 'http://127.0.0.1:3112';
const DATABASE_URL =
  process.env.SCALE_DATABASE_URL ?? 'postgresql://fsms:fsms_dev_password@127.0.0.1:5433/fsms';

const DRIVER_COUNT = 100;
const FINANCE_COUNT = 20;
const RATE_WINDOW_MS = 61_000;

type Account = { id: string; email: string; cookie: string };
type SlipResult = { status: number; id?: string; code?: string };

const runId = randomUUID().slice(0, 8);
const drivers: Account[] = [];
const finance: Account[] = [];
let admin: Account = { id: '', email: '', cookie: '' };
let lockEmail = '';
let sessionAccount: { id: string; email: string } = { id: '', email: '' };
let jpeg = new Uint8Array();
let pool: Pool | undefined;

/**
 * WHY: the scale database is a different port from the laptop database. Printing the URL
 * would print the password. The error names the variable and the status only.
 */
function databaseUrl(): string {
  return DATABASE_URL;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * WHY: a keep-alive socket to the proxy can reset while a hundred logins are in flight.
 * The request is sent again. A slip retry uses the same idempotency key, so the second
 * answer is the row the first request already stored.
 */
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      last = error;
      await delay(150 * (attempt + 1));
    }
  }
  throw last;
}

function emailFor(role: string, index: number): string {
  return `scale-${runId}-${role}-${index}@example.com`;
}

function forwardedIp(index: number): string {
  return `198.51.100.${(index % 250) + 1}`;
}

/**
 * WHY: the login ceiling is 20 per address per process and lasts fifteen minutes. Three
 * runs of the lock check would share one proxy address and the fourth run would answer
 * 429 before the account reached ten failures. The run id picks a different address.
 */
function lockCheckIp(): string {
  const octet = (Number.parseInt(runId.slice(0, 2), 16) % 250) + 1;
  return `203.0.113.${octet}`;
}

function decimalFromCents(cents: number): string {
  const whole = Math.trunc(cents / 100);
  const fraction = String(Math.abs(cents % 100)).padStart(2, '0');
  return `${whole}.${fraction}`;
}

/**
 * WHY: four logins at a time leave Argon2 room on the two API containers. Signing all
 * of them in at once would queue on the thread pool and look like a failed login.
 * The slip posts later are the burst the test is measuring.
 */
async function mapLimited<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) {
        return;
      }
      results[index] = await run(item, index);
    }
  }
  const workers = Math.min(size, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

async function waitForProxy(): Promise<void> {
  const deadline = Date.now() + 60_000;
  let last = 'unreachable';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${PROXY}/healthz`);
      if (response.ok) {
        return;
      }
      last = String(response.status);
    } catch (error) {
      last = error instanceof Error ? error.name : 'unreachable';
    }
    await delay(1_000);
  }
  throw new Error(`proxy /healthz did not answer (${last})`);
}

function sessionCookie(response: Response): string {
  const line = response.headers.getSetCookie().find((item) => item.startsWith('fsid='));
  const pair = line?.split(';')[0];
  if (pair === undefined || pair.length <= 'fsid='.length) {
    throw new Error('login did not set a session cookie');
  }
  return pair;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string } };
    return parsed.error?.code;
  } catch {
    return undefined;
  }
}

/**
 * WHY: setup logins go straight to one API with a distinct forwarded address. The login
 * ceiling is 20 per address per process, so a hundred drivers cannot share one address.
 * The checks themselves are sent to the proxy.
 */
async function login(
  base: string,
  email: string,
  password: string,
  ip: string | undefined,
): Promise<{ status: number; cookie?: string; code?: string }> {
  const headers: Record<string, string> = {
    origin: ORIGIN,
    'content-type': 'application/json',
  };
  if (ip !== undefined) {
    headers['x-forwarded-for'] = ip;
  }
  const response = await fetchRetry(`${base}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email, password }),
  });
  if (response.status !== 200) {
    return { status: response.status, code: await errorCode(response) };
  }
  return { status: 200, cookie: sessionCookie(response) };
}

/**
 * WHY: beforeAll opens the pool, and a failed open must not query a missing client.
 * The message does not include the database URL, which holds the password.
 */
function db(): Pool {
  if (pool === undefined) {
    throw new Error('database pool is not open');
  }
  return pool;
}

async function markMfaVerified(userId: string): Promise<void> {
  // WHY: login saves the session, and the response then saves it again. That second write
  // still has mfaVerified false, and under load it can land after a 50 ms check. The flag
  // is written until it stays true, or the finance correction is refused with 403.
  const deadline = Date.now() + 5_000;
  let stableSince: number | undefined;
  while (Date.now() < deadline) {
    const updated = await db().query(
      `UPDATE "session"
       SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
       WHERE sess->'user'->>'id' = $1`,
      [userId],
    );
    const stored = await db().query<{ verified: string | null }>(
      `SELECT sess->'user'->>'mfaVerified' AS verified
       FROM "session"
       WHERE sess->'user'->>'id' = $1`,
      [userId],
    );
    if ((updated.rowCount ?? 0) > 0 && stored.rows[0]?.verified === 'true') {
      if (stableSince === undefined) {
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= 300) {
        return;
      }
    } else {
      stableSince = undefined;
    }
    await delay(50);
  }
  throw new Error('session row was not marked verified');
}

async function insertUser(
  name: string,
  email: string,
  role: string,
  passwordHash: string,
): Promise<string> {
  const result = await db().query<{ id: string }>(
    `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
     VALUES ($1, $2, $3, $4, true, false)
     RETURNING id`,
    [name, email, role, passwordHash],
  );
  const id = result.rows[0]?.id;
  if (id === undefined) {
    throw new Error('user insert returned no id');
  }
  return id;
}

async function submitSlip(
  cookie: string,
  amount: string,
  idempotencyKey: string,
  confirmDuplicate = false,
): Promise<SlipResult> {
  // WHY: a full event loop answers 503, and the proxy answers 502 when it cannot dial that
  // process. The same idempotency key is sent again, so a retry cannot insert a second slip.
  // The caller still fires the first wave together. Eight waits of three seconds end while a
  // hundred-photo burst is still refusing uploads, so the loop keeps the same key until the
  // burst can drain. A Docker disk stall on this stack has frozen writes for about 12
  // minutes. During that stall the proxy can answer 504, and the retries can use up the
  // 300 requests a minute, so the API answers 429 with Retry-After. 429 is below 500, so
  // treating it as a finished upload would drop a slip the same key can still store.
  // confirmDuplicate is set when this photo was already stored today, so the checksum
  // warning does not hide the idempotency race.
  let last: SlipResult = { status: 503 };
  const deadline = Date.now() + SCALE_UPLOAD_DEADLINE_MS;
  let attempt = 0;
  while (Date.now() < deadline) {
    const body = new FormData();
    body.set('amount', amount);
    body.set('fuelType', 'petrol');
    body.set('idempotencyKey', idempotencyKey);
    if (confirmDuplicate) {
      body.set('confirmDuplicate', 'true');
    }
    body.set('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'slip.jpg');
    try {
      const response = await fetchWithTimeout(`${PROXY}/api/slips`, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie },
        body,
      });
      const text = await response.text();
      let id: string | undefined;
      let code: string | undefined;
      try {
        const parsed = JSON.parse(text) as { id?: string; error?: { code?: string } };
        id = typeof parsed.id === 'string' ? parsed.id : undefined;
        code = parsed.error?.code;
      } catch {
        code = undefined;
      }
      last = { status: response.status, id, code };
      const retryAfterHeader = response.headers.get('retry-after');
      if (!uploadShouldRetry(response.status, retryAfterHeader)) {
        return last;
      }
      await delay(uploadRetryDelayMs(response.status, retryAfterHeader, attempt));
      attempt += 1;
      continue;
    } catch {
      last = { status: 503 };
    }
    await delay(400 * (attempt + 1));
    attempt += 1;
  }
  return last;
}

async function countRows(sql: string, params: readonly unknown[]): Promise<number> {
  const result = await db().query<{ n: number }>(sql, params as unknown[]);
  return result.rows[0]?.n ?? 0;
}

type Committed = { cents: string; count: number };

async function committedToday(): Promise<Committed> {
  const result = await db().query<{ cents: string; n: number }>(
    `SELECT COALESCE(SUM(amount) * 100, 0)::bigint::text AS cents,
            COUNT(*)::int AS n
     FROM fuel_slips
     WHERE voided_at IS NULL
       AND business_date = (now() AT TIME ZONE 'Africa/Johannesburg')::date`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('committed total returned no row');
  }
  return { cents: row.cents, count: row.n };
}

async function readSummary(cookie: string): Promise<{
  today: { amount: string; count: number };
  week: { amount: string; count: number };
  month: { amount: string; count: number };
}> {
  // WHY: the summary is the shared database, read from one server. Its own address keeps
  // the read off the proxy's per-process ceiling, which the inserts are already spending.
  const response = await fetchRetry(`${API_A}/api/finance/totals/summary`, {
    headers: { cookie, 'x-forwarded-for': forwardedIp(220) },
  });
  if (response.status !== 200) {
    throw new Error(`totals summary returned ${response.status}`);
  }
  return (await response.json()) as {
    today: { amount: string; count: number };
    week: { amount: string; count: number };
    month: { amount: string; count: number };
  };
}

describe('two API servers behind the proxy', () => {
  beforeAll(async () => {
    await waitForProxy();
    await runMigrations(databaseUrl(), 'up');
    pool = new Pool({ connectionString: databaseUrl(), max: 4 });
    const passwordHash = await hashPassword(PASSWORD);
    jpeg = new Uint8Array(
      await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: 180, g: 40, b: 40 } },
      })
        .jpeg()
        .toBuffer(),
    );

    for (let index = 0; index < DRIVER_COUNT; index += 1) {
      const email = emailFor('driver', index);
      const id = await insertUser(`Scale Driver ${index}`, email, 'driver', passwordHash);
      drivers.push({ id, email, cookie: '' });
    }
    for (let index = 0; index < FINANCE_COUNT; index += 1) {
      const email = emailFor('finance', index);
      const id = await insertUser(`Scale Finance ${index}`, email, 'finance', passwordHash);
      finance.push({ id, email, cookie: '' });
    }
    const adminEmail = emailFor('admin', 0);
    admin = {
      id: await insertUser('Scale Admin', adminEmail, 'admin', passwordHash),
      email: adminEmail,
      cookie: '',
    };
    lockEmail = emailFor('lock', 0);
    await insertUser('Scale Lock', lockEmail, 'driver', passwordHash);
    const sessionEmail = emailFor('session', 0);
    sessionAccount = {
      id: await insertUser('Scale Session', sessionEmail, 'driver', passwordHash),
      email: sessionEmail,
    };

    await mapLimited(drivers, 4, async (driver, index) => {
      const base = index % 2 === 0 ? API_A : API_B;
      const signed = await login(base, driver.email, PASSWORD, forwardedIp(index));
      if (signed.status !== 200 || signed.cookie === undefined) {
        throw new Error(`driver login returned ${signed.status} ${signed.code ?? ''}`);
      }
      driver.cookie = signed.cookie;
    });
    await mapLimited(finance, 4, async (person, index) => {
      const signed = await login(API_A, person.email, PASSWORD, forwardedIp(100 + index));
      if (signed.status !== 200 || signed.cookie === undefined) {
        throw new Error(`finance login returned ${signed.status} ${signed.code ?? ''}`);
      }
      person.cookie = signed.cookie;
      await markMfaVerified(person.id);
    });
    const adminLogin = await login(API_A, admin.email, PASSWORD, forwardedIp(140));
    if (adminLogin.status !== 200 || adminLogin.cookie === undefined) {
      throw new Error(`admin login returned ${adminLogin.status} ${adminLogin.code ?? ''}`);
    }
    admin.cookie = adminLogin.cookie;
    await markMfaVerified(admin.id);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('keeps slips, locks, sessions, and totals correct across both servers', async () => {
    const uploaded = await Promise.all(
      drivers.map((driver) => submitSlip(driver.cookie, '10.00', randomUUID())),
    );
    const failed = uploaded.filter(
      (item) => (item.status !== 201 && item.status !== 200) || item.id === undefined,
    );
    assert.equal(
      failed.length,
      0,
      `(a) ${failed.length} uploads failed, first ${failed[0]?.status ?? ''} ${failed[0]?.code ?? ''}`,
    );
    const slipIds = uploaded.map((item) => item.id).filter((id): id is string => id !== undefined);
    assert.equal(slipIds.length, DRIVER_COUNT);
    assert.equal(
      await countRows(`SELECT count(*)::int AS n FROM fuel_slips WHERE id = ANY($1::uuid[])`, [
        slipIds,
      ]),
      DRIVER_COUNT,
      '(a) slip rows',
    );
    assert.equal(
      await countRows(
        `SELECT count(*)::int AS n
         FROM notification_outbox
         WHERE payload->>'slipId' = ANY($1::text[])`,
        [slipIds],
      ),
      DRIVER_COUNT,
      '(a) outbox rows',
    );

    const sharedKey = randomUUID();
    const firstDriver = drivers[0];
    assert.ok(firstDriver);
    const retries = await Promise.all(
      Array.from({ length: 50 }, () => submitSlip(firstDriver.cookie, '33.33', sharedKey, true)),
    );
    assert.equal(
      await countRows(`SELECT count(*)::int AS n FROM fuel_slips WHERE idempotency_key = $1`, [
        sharedKey,
      ]),
      1,
      `(b) statuses ${retries.map((item) => item.status).join(',')}`,
    );

    const targetId = slipIds[0];
    assert.ok(targetId);
    const corrections = await Promise.all(
      finance.map(async (person) => {
        const response = await fetchRetry(`${PROXY}/api/finance/slips/${targetId}`, {
          method: 'PATCH',
          headers: {
            origin: ORIGIN,
            cookie: person.cookie,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            amount: '10.50',
            reason: 'The photo shows ten rand fifty.',
            expectedVersion: 1,
          }),
        });
        return { status: response.status, code: await errorCode(response) };
      }),
    );
    const saved = corrections.filter((item) => item.status === 200).length;
    const stale = corrections.filter(
      (item) => item.status === 409 && item.code === 'STALE_VERSION',
    ).length;
    assert.equal(saved, 1, `(c) successes ${saved}`);
    assert.equal(stale, FINANCE_COUNT - 1, `(c) stale ${stale}`);

    const lockIp = lockCheckIp();
    const wrong = await Promise.all(
      Array.from({ length: 10 }, () => login(PROXY, lockEmail, WRONG_PASSWORD, lockIp)),
    );
    assert.deepEqual(
      wrong.map((item) => item.status),
      Array.from({ length: 10 }, () => 401),
      `(d) statuses ${wrong.map((item) => `${item.status}:${item.code ?? ''}`).join(',')}`,
    );
    const locked = await db().query<{ failed_attempts: number; locked_until: Date | null }>(
      `SELECT failed_attempts, locked_until FROM users WHERE email = $1`,
      [lockEmail],
    );
    assert.equal(locked.rows[0]?.failed_attempts, 10, '(d) failed attempts');
    assert.ok(locked.rows[0]?.locked_until !== null && locked.rows[0]?.locked_until !== undefined);
    const blocked = await login(PROXY, lockEmail, WRONG_PASSWORD, lockIp);
    assert.equal(blocked.status, 429, `(d) lock status ${blocked.status} ${blocked.code ?? ''}`);
    const still = await db().query<{ failed_attempts: number }>(
      `SELECT failed_attempts FROM users WHERE email = $1`,
      [lockEmail],
    );
    assert.equal(still.rows[0]?.failed_attempts, 10, '(d) attempts after the lock');

    const signedIn = await login(API_A, sessionAccount.email, PASSWORD, forwardedIp(150));
    assert.equal(signedIn.status, 200, `(e) login ${signedIn.status} ${signedIn.code ?? ''}`);
    assert.ok(signedIn.cookie);
    const accepted = await fetchRetry(`${API_B}/api/auth/me`, {
      headers: { cookie: signedIn.cookie },
    });
    assert.equal(accepted.status, 200, `(e) server B returned ${accepted.status}`);

    const disabledAt = Date.now();
    const disabled = await fetchRetry(`${API_A}/api/admin/users/${sessionAccount.id}/disable`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: admin.cookie,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(disabled.status, 204, `(f) disable returned ${disabled.status}`);
    let ended = 0;
    let elapsed = 0;
    for (;;) {
      const again = await fetchRetry(`${API_B}/api/auth/me`, {
        headers: { cookie: signedIn.cookie },
      });
      ended = again.status;
      elapsed = Date.now() - disabledAt;
      if (ended === 401 || elapsed > 65_000) {
        break;
      }
      await delay(250);
    }
    assert.equal(ended, 401, `(f) server B still returned ${ended} after ${elapsed}ms`);
    assert.ok(elapsed <= 65_000, `(f) took ${elapsed}ms`);

    // WHY: the in-memory limiter allows 300 requests a minute on each API. The hundred
    // uploads, the retries, and the two hundred inserts together pass that if they share
    // one process. Waiting out the window keeps the inserts from being counted as 429.
    await delay(RATE_WINDOW_MS);

    const financeUser = finance[0];
    assert.ok(financeUser);
    const before = await readSummary(financeUser.cookie);
    const planned = Array.from({ length: 200 }, (_, index) => {
      const driver = drivers[index % DRIVER_COUNT];
      assert.ok(driver);
      return { cookie: driver.cookie, amount: decimalFromCents(40_000 + index) };
    });
    const plannedCents = planned.reduce((sum, item) => sum + parseMoney(item.amount), 0n);
    let stop = false;
    let watchError: unknown;
    const samples: bigint[] = [];
    const watching = (async () => {
      try {
        while (!stop && samples.length < 20) {
          const earlier = await committedToday();
          const summary = await readSummary(financeUser.cookie);
          const later = await committedToday();
          const seen = parseMoney(summary.today.amount);
          samples.push(seen);
          if (seen < BigInt(earlier.cents) || seen > BigInt(later.cents)) {
            throw new Error(
              `(g) summary ${summary.today.amount} outside committed ${earlier.cents}..${later.cents}`,
            );
          }
          await delay(1_000);
        }
      } catch (error) {
        watchError = error;
        stop = true;
      }
    })();
    const burst = await Promise.all(
      planned.map((item) => submitSlip(item.cookie, item.amount, randomUUID(), true)),
    );
    stop = true;
    await watching;
    if (watchError) {
      throw watchError;
    }
    const burstFailed = burst.filter((item) => item.status !== 201 && item.status !== 200);
    assert.equal(
      burstFailed.length,
      0,
      `(g) ${burstFailed.length} inserts failed, first ${burstFailed[0]?.status ?? ''} ${burstFailed[0]?.code ?? ''}`,
    );
    const after = await readSummary(financeUser.cookie);
    const stored = await committedToday();
    assert.equal(stored.count, before.today.count + 200, '(g) committed count');
    assert.equal(parseMoney(after.today.amount) - parseMoney(before.today.amount), plannedCents);
    assert.equal(after.today.count - before.today.count, 200);
    assert.equal(parseMoney(after.week.amount) - parseMoney(before.week.amount), plannedCents);
    assert.equal(parseMoney(after.month.amount) - parseMoney(before.month.amount), plannedCents);
    assert.equal(parseMoney(after.today.amount), BigInt(stored.cents));
    assert.equal(after.today.count, stored.count);
    assert.ok(samples.length > 0, '(g) summary was not read during the inserts');
  });
});
