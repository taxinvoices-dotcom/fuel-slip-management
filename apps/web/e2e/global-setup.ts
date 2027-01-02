import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'otplib';
import pg from 'pg';
import { writeSlipFixture } from './fixture.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const authFile = resolve(here, '.auth/admin.json');
const origin = 'http://localhost:3000';

/**
 * WHY: the journeys need the compose stack, a migrated database, and one admin who can
 * already pass the authenticator. Doing that once keeps each test free to create its own users.
 */
export default async function globalSetup(): Promise<void> {
  // WHY: a Linux container used only for WebKit cannot bind this Windows project folder.
  // Compose from that container would mount an empty directory and take the stack down.
  // The host starts the stack first, and this flag leaves those containers alone.
  if (process.env.FSMS_E2E_STACK_READY === '1') {
    await ensureE2eDatabaseOverTcp();
  } else {
    execFileSync(
      'docker',
      [
        'compose',
        '-f',
        'docker-compose.yml',
        '-f',
        'docker-compose.e2e.yml',
        'up',
        '-d',
        '--wait',
        'postgres',
      ],
      { cwd: root, stdio: 'inherit' },
    );
    ensureE2eDatabase();
    execFileSync(
      'docker',
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.e2e.yml', 'up', '-d', '--wait'],
      { cwd: root, stdio: 'inherit' },
    );
    // WHY: the API reads the TypeScript files when the process starts. A container that is
    // already up keeps the previous code, and a journey would then test yesterday's server.
    execFileSync(
      'docker',
      ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.e2e.yml', 'restart', 'api'],
      { cwd: root, stdio: 'inherit' },
    );
  }
  await waitForHealth();
  const env = {
    ...process.env,
    DATABASE_URL:
      process.env.DATABASE_URL ?? 'postgresql://fsms:fsms_dev_password@127.0.0.1:5432/fsms_e2e',
  };
  execFileSync('npm', ['run', 'db:migrate'], { cwd: root, stdio: 'inherit', env, shell: true });
  try {
    execFileSync('npm', ['run', 'db:seed'], { cwd: root, stdio: 'inherit', env, shell: true });
  } catch {
    // WHY: a second run finds the seed admin already present. The journeys create their own
    // users, so the existing seed rows can stay.
  }
  mkdirSync(resolve(here, '.auth'), { recursive: true });
  await writeSlipFixture(resolve(here, '.generated'));
  await waitForBuiltWeb();
  await enrolSeedAdmin();
}

/**
 * WHY: the API can answer /healthz before the rebuilt files are readable on this Windows
 * bind mount. A script that 500s leaves the authenticator page on Loading, and the code box
 * never appears.
 */
/**
 * WHY: restarting the API does not wait for the health check. Asking compose to wait
 * again rebuilds the web app a second time, and that rebuild can stall on this disk.
 */
/**
 * WHY: CREATE DATABASE cannot run inside the app migration. The journeys keep their own
 * database so a performance seed on the laptop database cannot slow the finance pages.
 */
/**
 * WHY: the journeys database is created once. A browser container that cannot call
 * compose still needs that database before the migration runs.
 */
async function ensureE2eDatabaseOverTcp(): Promise<void> {
  const client = new pg.Client({
    connectionString: 'postgresql://fsms:fsms_dev_password@127.0.0.1:5432/fsms',
  });
  await client.connect();
  try {
    const found = await client.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'fsms_e2e') AS exists",
    );
    if (found.rows[0]?.exists !== true) {
      await client.query('CREATE DATABASE fsms_e2e');
    }
  } finally {
    await client.end();
  }
}

function ensureE2eDatabase(): void {
  const found = execFileSync(
    'docker',
    [
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.e2e.yml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'fsms',
      '-d',
      'fsms',
      '-tAc',
      "SELECT 1 FROM pg_database WHERE datname = 'fsms_e2e'",
    ],
    { cwd: root, encoding: 'utf8' },
  ).trim();
  if (found === '1') {
    return;
  }
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.e2e.yml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'fsms',
      '-d',
      'fsms',
      '-c',
      'CREATE DATABASE fsms_e2e',
    ],
    { cwd: root, stdio: 'inherit' },
  );
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(5_000) });
      if (response.ok) {
        return;
      }
    } catch {
      // The process is still starting. The next try is the recovery.
    }
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 500);
    });
  }
  throw new Error('The API did not become healthy after the restart.');
}

async function waitForBuiltWeb(): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const page = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(5_000) });
      if (page.ok) {
        const html = await page.text();
        const asset = /\/assets\/index-[^"]+\.js/.exec(html)?.[0];
        if (asset) {
          const script = await fetch(`${origin}${asset}`, { signal: AbortSignal.timeout(5_000) });
          if (script.ok) {
            return;
          }
        }
      }
    } catch {
      // WHY: a bind-mount read can stall past the fetch timeout. The next try is the
      // recovery. Failing the suite on the first stall would hide a stack that is about
      // to become ready.
    }
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 500);
    });
  }
  throw new Error('The built web app did not become ready.');
}

async function enrolSeedAdmin(): Promise<void> {
  const cookie = await login('admin@dev.example', 'dev-fuel-slip');
  const me = await getJson('/api/auth/me', cookie);
  if (me.mfaEnrolled === true) {
    const saved = readSavedSecret();
    if (!saved) {
      throw new Error(
        'The seed admin already has an authenticator, and the saved secret is missing.',
      );
    }
    return;
  }
  const setup = await postJson('/api/auth/mfa/setup', cookie, {});
  const secret = new URL(String(setup.otpauthUrl)).searchParams.get('secret');
  if (!secret) {
    throw new Error('Authenticator setup did not return a secret.');
  }
  const code = await generate({ secret });
  await postJson('/api/auth/mfa/verify', cookie, { code });
  writeFileSync(authFile, JSON.stringify({ secret, lastCode: code }));
}

function readSavedSecret(): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(authFile, 'utf8')) as { secret?: unknown };
    return typeof parsed.secret === 'string' ? parsed.secret : undefined;
  } catch {
    return undefined;
  }
}

async function login(email: string, password: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  let status = 0;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      if (response.ok) {
        const cookie = response.headers.getSetCookie().find((item) => item.startsWith('fsid='));
        if (!cookie) {
          throw new Error('Seed admin login did not set a session cookie.');
        }
        return cookie.split(';')[0] ?? cookie;
      }
      if (status !== 500 && status !== 503) {
        break;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('session cookie')) {
        throw error;
      }
    }
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 1_000);
    });
  }
  throw new Error(`Seed admin login failed with ${status}.`);
}

async function getJson(path: string, cookie: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${origin}${path}`, { headers: { Cookie: cookie, Origin: origin } });
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}.`);
  }
  return (await response.json()) as Record<string, unknown>;
}

async function postJson(
  path: string,
  cookie: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${path} failed with ${response.status}.`);
  }
  return (await response.json()) as Record<string, unknown>;
}
