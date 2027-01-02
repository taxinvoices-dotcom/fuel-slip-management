import { config as loadDotenv } from 'dotenv';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'otplib';
import { Pool } from 'pg';
import {
  decimalAmount,
  LOAD_AMOUNT_COUNT,
  LOAD_DRIVER_COUNT,
  LOAD_FINANCE_COUNT,
  loadDriverEmail,
  loadFinanceEmail,
  loadTargetRefusal,
} from './load-plan.ts';
import { DEV_PASSWORD } from './seed-plan.ts';
import { writeLoadPhoto } from './write-load-photo.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const generated = resolve(root, 'tests/load/.generated');
const accountsFile = resolve(generated, 'finance-accounts.json');
const driversFile = resolve(generated, 'driver-emails.json');
const amountsFile = resolve(generated, 'amounts.json');

type FinanceAccount = {
  email: string;
  totpSecret: string;
};

/**
 * WHY: the module is imported by tests. Connecting on import would enrol authenticators
 * during `npm test`. Only a process launched as this file should talk to the API.
 */
function isDirectRun(fileName: string): boolean {
  return process.argv.some((argument) => basename(argument) === fileName);
}

/**
 * WHY: a missing address would send the setup at localhost by accident, or open the
 * wrong database. The fallback is only for the documented local default.
 */
function requiredEnv(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is missing.`);
  }
  return value;
}

/**
 * WHY: the session cookie is the only credential after login. The value is kept in
 * memory for the next call and is never written to the setup log.
 */
function cookieFrom(response: Response): string {
  const cookie = response.headers.getSetCookie().find((item) => item.startsWith('fsid='));
  if (!cookie) {
    throw new Error('Login did not set a session cookie.');
  }
  return cookie.split(';')[0] ?? cookie;
}

/**
 * WHY: login, setup, and verify are JSON writes, so each one must send Origin. A missing
 * Origin is refused before the password or the authenticator code is checked.
 */
async function postJson(
  baseUrl: string,
  origin: string,
  path: string,
  body: unknown,
  cookie?: string,
): Promise<{ status: number; json: Record<string, unknown>; cookie?: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: origin,
  };
  if (cookie !== undefined) {
    headers.Cookie = cookie;
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  if (text.length > 0) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  const nextCookie = response.headers.getSetCookie().some((item) => item.startsWith('fsid='))
    ? cookieFrom(response)
    : cookie;
  return { status: response.status, json, cookie: nextCookie };
}

/**
 * WHY: a second setup run must reuse the enrolled secrets. Minting a new authenticator
 * would fail, because the API refuses a second enrolment.
 */
function readSavedAccounts(): FinanceAccount[] {
  try {
    const parsed = JSON.parse(readFileSync(accountsFile, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is FinanceAccount => {
      return (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as FinanceAccount).email === 'string' &&
        typeof (item as FinanceAccount).totpSecret === 'string'
      );
    });
  } catch {
    return [];
  }
}

/**
 * WHY: 200 finance VUs cannot share one authenticator. The API rejects a reused TOTP step,
 * so each VU needs its own enrolled user. The password hash is copied from the seed admin
 * so this script does not have to load Argon2 on a Windows laptop.
 */
async function ensureUsers(pool: Pool): Promise<void> {
  const hash = await pool.query<{ password_hash: string }>(
    `SELECT password_hash FROM users WHERE email = 'admin@dev.example' LIMIT 1`,
  );
  const passwordHash = hash.rows[0]?.password_hash;
  if (!passwordHash) {
    throw new Error('The dev seed is missing. Run npm run db:seed first.');
  }
  for (let index = 1; index <= LOAD_FINANCE_COUNT; index += 1) {
    await pool.query(
      `INSERT INTO users (name, email, role, password_hash, must_change_password)
       VALUES ($1, $2, 'finance', $3, false)
       ON CONFLICT (email) DO NOTHING`,
      [`Load Finance ${index.toString()}`, loadFinanceEmail(index), passwordHash],
    );
  }
  for (let index = 1; index <= LOAD_DRIVER_COUNT; index += 1) {
    await pool.query(
      `INSERT INTO users (name, email, role, password_hash, must_change_password)
       VALUES ($1, $2, 'driver', $3, false)
       ON CONFLICT (email) DO NOTHING`,
      [`Load Driver ${index.toString()}`, loadDriverEmail(index), passwordHash],
    );
  }
}

async function enrolFinance(
  pool: Pool,
  baseUrl: string,
  origin: string,
  password: string,
): Promise<FinanceAccount[]> {
  const saved = new Map(readSavedAccounts().map((account) => [account.email, account.totpSecret]));
  const accounts: FinanceAccount[] = [];
  for (let index = 1; index <= LOAD_FINANCE_COUNT; index += 1) {
    const email = loadFinanceEmail(index);
    const row = await pool.query<{ totp_enabled: boolean }>(
      `SELECT totp_enabled FROM users WHERE email = $1`,
      [email],
    );
    const enrolled = row.rows[0]?.totp_enabled === true;
    const existingSecret = saved.get(email);
    if (enrolled) {
      if (!existingSecret) {
        throw new Error(
          'A load finance user already has an authenticator, and the saved secret is missing.',
        );
      }
      accounts.push({ email, totpSecret: existingSecret });
      continue;
    }
    const login = await postJson(baseUrl, origin, '/api/auth/login', { email, password });
    if (login.status !== 200 || login.cookie === undefined) {
      throw new Error(`Load finance login failed with ${login.status}.`);
    }
    const setup = await postJson(baseUrl, origin, '/api/auth/mfa/setup', {}, login.cookie);
    if (setup.status !== 200) {
      throw new Error(`Authenticator setup failed with ${setup.status}.`);
    }
    const otpauthUrl = setup.json.otpauthUrl;
    if (typeof otpauthUrl !== 'string') {
      throw new Error('Authenticator setup did not return a secret.');
    }
    const secret = new URL(otpauthUrl).searchParams.get('secret');
    if (!secret) {
      throw new Error('Authenticator setup did not return a secret.');
    }
    const code = await generate({ secret });
    const verify = await postJson(baseUrl, origin, '/api/auth/mfa/verify', { code }, login.cookie);
    if (verify.status !== 200) {
      throw new Error(`Authenticator verify failed with ${verify.status}.`);
    }
    accounts.push({ email, totpSecret: secret });
  }
  return accounts;
}

/**
 * WHY: the search iteration must ask for an amount that exists. A random amount would
 * measure an empty page, and that page is cheaper than a hit on the 500,000-slip table.
 */
async function writeAmounts(pool: Pool): Promise<void> {
  const found = await pool.query<{ amount: string }>(
    `SELECT DISTINCT amount::text AS amount
     FROM fuel_slips
     WHERE voided_at IS NULL
     ORDER BY 1
     LIMIT $1`,
    [LOAD_AMOUNT_COUNT],
  );
  if (found.rows.length === 0) {
    throw new Error('No slip amounts were found. Seed the database first.');
  }
  const amounts = found.rows.map((row) => decimalAmount(row.amount));
  writeFileSync(amountsFile, `${JSON.stringify(amounts, null, 2)}\n`);
}

/**
 * WHY: k6 cannot enrol 200 authenticators or pick amounts that exist. This command does
 * that once, writes the secrets beside the scripts, and refuses a production target
 * before it opens a connection.
 */
async function main(): Promise<void> {
  loadDotenv({ path: resolve(root, '.env') });
  const baseUrl = requiredEnv('LOAD_BASE_URL', 'http://localhost:3000').replace(/\/$/, '');
  const origin = requiredEnv('LOAD_ORIGIN', process.env.APP_ORIGIN ?? 'http://localhost:3000');
  const databaseUrl = requiredEnv('DATABASE_URL');
  const password = process.env.LOAD_PASSWORD ?? DEV_PASSWORD;
  const refusal = loadTargetRefusal({
    nodeEnv: process.env.NODE_ENV,
    baseUrl,
    databaseUrl,
  });
  if (refusal !== undefined) {
    throw new Error(refusal);
  }
  mkdirSync(generated, { recursive: true });
  mkdirSync(resolve(root, 'tests/load/results'), { recursive: true });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await ensureUsers(pool);
    const accounts = await enrolFinance(pool, baseUrl, origin, password);
    writeFileSync(accountsFile, `${JSON.stringify(accounts, null, 2)}\n`);
    const drivers = Array.from({ length: LOAD_DRIVER_COUNT }, (_, index) =>
      loadDriverEmail(index + 1),
    );
    writeFileSync(driversFile, `${JSON.stringify(drivers, null, 2)}\n`);
    await writeAmounts(pool);
    await writeLoadPhoto();
    // WHY: ANALYZE updates planner statistics and leaves the visibility map empty. Totals
    // then fetch every heap row, and 100 finance readers miss the 300 ms bar. VACUUM sets
    // the map so the covering index can answer without the heap. It does not delete slips.
    await pool.query('VACUUM (ANALYZE) fuel_slips');
    process.stdout.write(
      `Load setup wrote ${accounts.length.toString()} finance accounts, ${drivers.length.toString()} drivers, and a 1 MB photo.\n`,
    );
  } finally {
    await pool.end();
  }
}

if (isDirectRun('load-setup.ts')) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Load setup failed.';
    console.error(message);
    process.exit(1);
  });
}
