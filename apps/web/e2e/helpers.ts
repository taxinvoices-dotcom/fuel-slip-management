import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { generate } from 'otplib';
import pg from 'pg';
import sharp from 'sharp';
import { FIXTURE_NAME } from './fixture.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const ORIGIN = 'http://localhost:3000';
export const FIXTURE_PATH = resolve(here, '.generated', FIXTURE_NAME);
export const PASSWORD = 'E2e-pass-word-9';

export type Role = 'driver' | 'finance' | 'admin';

export type TestUser = {
  id: string;
  name: string;
  email: string;
  password: string;
  role: Role;
  totpSecret?: string;
  lastTotp?: string;
};

type AdminSession = {
  cookie: string;
  secret: string;
};

/**
 * WHY: each test owns its people. Sharing the seed driver would make one journey's slip
 * show up in another journey's list, and a failure would be impossible to place.
 */
export async function createUser(
  request: APIRequestContext,
  role: Role,
  label: string,
): Promise<TestUser> {
  const admin = await adminSession(request);
  const stamp = crypto.randomUUID().slice(0, 8);
  const email = `${role}.${label}.${stamp}@e2e.example`;
  const name = `${label} ${stamp}`;
  const created = await request.post('/api/admin/users', {
    headers: adminHeaders(admin.cookie),
    data: { name, email, phone: null, role },
  });
  expect(created.status()).toBe(201);
  const body = (await created.json()) as { user: { id: string }; password: string };
  const user: TestUser = {
    id: body.user.id,
    name,
    email,
    password: body.password,
    role,
  };
  await finishFirstLogin(request, user);
  return user;
}

export async function signIn(page: Page, user: TestUser): Promise<void> {
  await openLogin(page);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  if (user.role === 'driver') {
    await expectHome(page, 'Send a slip');
    return;
  }
  await expect(page.getByLabel('6-digit code')).toBeVisible();
  await page.getByLabel('6-digit code').fill(await nextTotp(user));
  await page.getByRole('button', { name: 'Continue' }).click();
  const home = user.role === 'finance' ? 'Finance' : 'Users';
  await expectHome(page, home, user);
}

/**
 * WHY: a dropped stylesheet leaves the developer error screen, and a signed-in visit to
 * /login redirects home. The journey needs the email box, so this waits for that box,
 * reloads once after the error screen, and signs the previous person out.
 */
async function openLogin(page: Page): Promise<void> {
  try {
    await page.goto('/login');
  } catch (error) {
    // WHY: sign-out already sends the browser to /login?next=. A second visit to /login
    // can lose that race on WebKit, even though the sign-in form is on screen.
    if (!(error instanceof Error) || !error.message.includes('interrupted by another navigation')) {
      throw error;
    }
    await page.waitForURL(/\/login/);
  }
  const email = page.getByLabel('Email');
  const signOut = page.getByRole('button', { name: 'Sign out' });
  const crashed = page.getByRole('heading', { name: 'Unexpected Application Error!' });
  try {
    await expect(email.or(signOut).or(crashed)).toBeVisible();
  } catch {
    // WHY: the shell can stay on Loading when a lazy file is slow or dropped. One reload
    // asks for the file again. A second miss is a real failure.
    await page.reload();
    await expect(email.or(signOut).or(crashed)).toBeVisible();
  }
  if (await crashed.isVisible()) {
    await page.reload();
    await expect(email.or(signOut)).toBeVisible();
  }
  if (await signOut.isVisible()) {
    await signOut.click();
  }
  await expect(email).toBeVisible();
}

/**
 * WHY: a slow chunk leaves the shell on Loading, and a hung authenticator check leaves
 * Continue on Working. One reload recovers a dropped file. A staff reload may need a new
 * code, because the first code can already have been accepted.
 */
async function expectHome(page: Page, heading: string, user?: TestUser): Promise<void> {
  const home = page.getByRole('heading', { name: heading });
  try {
    await expect(home).toBeVisible();
    return;
  } catch {
    await page.reload();
  }
  if (user && (await page.getByLabel('6-digit code').isVisible())) {
    await page.getByLabel('6-digit code').fill(await nextTotp(user));
    await page.getByRole('button', { name: 'Continue' }).click();
  }
  await expect(home).toBeVisible();
}

export async function sendSlip(
  page: Page,
  amount: string,
  fuel: 'Petrol' | 'Diesel',
): Promise<void> {
  await page.goto('/submit');
  await expect(page.getByRole('heading', { name: 'Send a slip' })).toBeVisible();
  await page.locator('input[capture="environment"]').setInputFiles(FIXTURE_PATH);
  await expect(page.getByRole('button', { name: 'Next' })).toBeVisible();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByLabel('Amount').fill(amount);
  await page.getByRole('radio', { name: fuel }).click();
  const upload = page.waitForResponse(
    (response) => response.url().includes('/api/slips') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Send slip' }).click();
  await upload;
  await expect(page.getByText('Sent. The slip was saved.')).toBeVisible();
}

export async function driverApi(
  request: APIRequestContext,
  user: TestUser,
): Promise<{ cookie: string }> {
  const login = await request.post('/api/auth/login', {
    headers: { Origin: ORIGIN },
    data: { email: user.email, password: user.password },
  });
  expect(login.ok()).toBeTruthy();
  return { cookie: cookieFrom(login) };
}

export async function staffApi(
  request: APIRequestContext,
  user: TestUser,
): Promise<{ cookie: string }> {
  const login = await request.post('/api/auth/login', {
    headers: { Origin: ORIGIN },
    data: { email: user.email, password: user.password },
  });
  expect(login.ok()).toBeTruthy();
  const cookie = cookieFrom(login);
  const challenge = await request.post('/api/auth/mfa/challenge', {
    headers: adminHeaders(cookie),
    data: { code: await nextTotp(user) },
  });
  expect(challenge.ok()).toBeTruthy();
  return { cookie };
}

export async function createSlipViaApi(
  request: APIRequestContext,
  driver: TestUser,
  amount: string,
  slipNumber?: string,
): Promise<{ id: string }> {
  const session = await driverApi(request, driver);
  const response = await request.post('/api/slips', {
    headers: { Cookie: session.cookie, Origin: ORIGIN },
    multipart: {
      photo: {
        name: 'slip.jpg',
        mimeType: 'image/jpeg',
        buffer: await apiPhoto(),
      },
      amount,
      fuelType: 'diesel',
      idempotencyKey: crypto.randomUUID(),
      confirmDuplicate: 'true',
      ...(slipNumber ? { slipNumber } : {}),
    },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id: string };
  return { id: body.id };
}

export async function expireSessions(userId: string): Promise<void> {
  // WHY: this delete does not go through the API, so the process cannot clear its session
  // read cache. That cache may reuse the row for one second. A Send that follows at once
  // can still save the slip, and the ended-session screen never appears. Waiting past that
  // second makes the next request read the missing row.
  const pool = new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgresql://fsms:fsms_dev_password@127.0.0.1:5432/fsms_e2e',
  });
  try {
    await pool.query(`DELETE FROM session WHERE sess -> 'user' ->> 'id' = $1`, [userId]);
  } finally {
    await pool.end();
  }
  await new Promise((resolveWait) => {
    setTimeout(resolveWait, 1_100);
  });
}

export async function photoRecord(
  slipId: string,
): Promise<{ photoBytes: number; photoKey: string }> {
  const pool = new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? 'postgresql://fsms:fsms_dev_password@127.0.0.1:5432/fsms_e2e',
  });
  try {
    const result = await pool.query<{ photo_bytes: number; photo_key: string }>(
      `SELECT photo_bytes, photo_key FROM fuel_slips WHERE id = $1`,
      [slipId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error('The slip row was missing.');
    }
    return { photoBytes: row.photo_bytes, photoKey: row.photo_key };
  } finally {
    await pool.end();
  }
}

export async function queuePhotoCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolveDb, reject) => {
      const open = indexedDB.open('fsms-slip-queue');
      open.onsuccess = () => resolveDb(open.result);
      open.onerror = () => reject(open.error ?? new Error('queue open failed'));
    });
    if (!db.objectStoreNames.contains('items')) {
      db.close();
      return 0;
    }
    const count = await new Promise<number>((resolveCount, reject) => {
      const tx = db.transaction('items', 'readonly');
      const request = tx.objectStore('items').count();
      request.onsuccess = () => resolveCount(request.result);
      request.onerror = () => reject(request.error ?? new Error('queue count failed'));
    });
    db.close();
    return count;
  });
}

export async function mailSubjects(): Promise<string[]> {
  const response = await fetch('http://127.0.0.1:8025/api/v1/messages');
  if (!response.ok) {
    throw new Error('Mailpit did not return the inbox.');
  }
  const body = (await response.json()) as { messages?: { Subject?: string }[] };
  return (body.messages ?? []).map((message) => message.Subject ?? '');
}

/**
 * WHY: the 4 MB fixture is over the 3 MB upload cap. The phone compresses before it sends.
 * This helper has to do the same, or the API answers 413 and the journey never starts.
 */
async function apiPhoto(): Promise<Buffer> {
  return sharp(readFileSync(FIXTURE_PATH))
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside' })
    .jpeg({ quality: 70 })
    .toBuffer();
}

async function finishFirstLogin(request: APIRequestContext, user: TestUser): Promise<void> {
  const login = await request.post('/api/auth/login', {
    headers: { Origin: ORIGIN },
    data: { email: user.email, password: user.password },
  });
  expect(login.ok()).toBeTruthy();
  const cookie = cookieFrom(login);
  const changed = await request.post('/api/auth/change-password', {
    headers: adminHeaders(cookie),
    data: { currentPassword: user.password, newPassword: PASSWORD },
  });
  expect(changed.ok()).toBeTruthy();
  user.password = PASSWORD;
  if (user.role === 'driver') {
    return;
  }
  const setup = await request.post('/api/auth/mfa/setup', {
    headers: adminHeaders(cookie),
    data: {},
  });
  expect(setup.ok()).toBeTruthy();
  const setupBody = (await setup.json()) as { otpauthUrl: string };
  const secret = new URL(setupBody.otpauthUrl).searchParams.get('secret');
  if (!secret) {
    throw new Error('Authenticator setup did not return a secret.');
  }
  user.totpSecret = secret;
  const code = await generate({ secret });
  user.lastTotp = code;
  const verify = await request.post('/api/auth/mfa/verify', {
    headers: adminHeaders(cookie),
    data: { code },
  });
  expect(verify.ok()).toBeTruthy();
}

async function adminSession(request: APIRequestContext): Promise<AdminSession> {
  const secret = readAdminSecret();
  const login = await request.post('/api/auth/login', {
    headers: { Origin: ORIGIN },
    data: { email: 'admin@dev.example', password: 'dev-fuel-slip' },
  });
  if (!login.ok()) {
    const retry = await request.post('/api/auth/login', {
      headers: { Origin: ORIGIN },
      data: { email: 'admin@dev.example', password: 'dev-fuel-slip' },
    });
    expect(retry.ok()).toBeTruthy();
    const cookie = cookieFrom(retry);
    const challenge = await request.post('/api/auth/mfa/challenge', {
      headers: adminHeaders(cookie),
      data: { code: await freshCode(secret, readAdminLastCode()) },
    });
    expect(challenge.ok()).toBeTruthy();
    return { cookie, secret };
  }
  const cookie = cookieFrom(login);
  const challenge = await request.post('/api/auth/mfa/challenge', {
    headers: adminHeaders(cookie),
    data: { code: await freshCode(secret, readAdminLastCode()) },
  });
  expect(challenge.ok()).toBeTruthy();
  return { cookie, secret };
}

function readAdminSecret(): string {
  const parsed = readAdminFile();
  if (typeof parsed.secret !== 'string') {
    throw new Error('The seed admin authenticator secret is missing.');
  }
  return parsed.secret;
}

function readAdminLastCode(): string | undefined {
  const parsed = readAdminFile();
  return typeof parsed.lastCode === 'string' ? parsed.lastCode : undefined;
}

function readAdminFile(): { secret?: unknown; lastCode?: unknown } {
  return JSON.parse(readFileSync(resolve(here, '.auth/admin.json'), 'utf8')) as {
    secret?: unknown;
    lastCode?: unknown;
  };
}

async function nextTotp(user: TestUser): Promise<string> {
  if (!user.totpSecret) {
    throw new Error('This staff user has no authenticator secret.');
  }
  const code = await freshCode(user.totpSecret, user.lastTotp);
  user.lastTotp = code;
  return code;
}

/**
 * WHY: the server refuses a code from a step it already accepted. Two sign-ins inside
 * the same half minute would otherwise fail as a reused code.
 */
async function freshCode(secret: string, previous: string | undefined): Promise<string> {
  let code = await generate({ secret });
  if (previous !== undefined && code === previous) {
    // WHY: a code lasts 30 seconds. A slow machine can spend several seconds inside the
    // poll, so 35 seconds can end before the next code appears.
    await expect.poll(async () => generate({ secret }), { timeout: 45_000 }).not.toBe(previous);
    code = await generate({ secret });
  }
  if (secret === readAdminSecret()) {
    writeAdminLastCode(code);
  }
  return code;
}

function writeAdminLastCode(code: string): void {
  const parsed = readAdminFile();
  writeFileSync(resolve(here, '.auth/admin.json'), JSON.stringify({ ...parsed, lastCode: code }));
}

function cookieFrom(response: { headersArray: () => { name: string; value: string }[] }): string {
  const cookies = response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value);
  const match = cookies.map((value) => /fsid=[^;]+/.exec(value)?.[0]).find(Boolean);
  if (!match) {
    throw new Error('The login response did not set the session cookie.');
  }
  return match;
}

function adminHeaders(cookie: string): Record<string, string> {
  return { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/json' };
}
