import { spawn } from 'node:child_process';
import { assert, describe, it } from './node-compat.ts';
import { fileURLToPath } from 'node:url';

const childFlag = '--shutdown-child';

// WHY: tests must supply their own settings so they behave the same on every machine and in CI.
// The database address uses a closed local port because this check never connects.
const testEnv = {
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-only-session-secret-change-me-32ch',
  TOTP_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  APP_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://fsms:test-only-password@127.0.0.1:1/fsms',
  S3_ENDPOINT: 'http://127.0.0.1:9000',
  S3_REGION: 'af-south-1',
  S3_BUCKET: 'fuel-slips-test',
  S3_ACCESS_KEY: 'test-access-key',
  S3_SECRET_KEY: 'test-only-s3-secret',
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '1025',
  SMTP_FROM: 'Fuel Slips <slips@localhost>',
  TZ: 'Africa/Johannesburg',
} as const;

const osEnvKeys = [
  'SystemRoot',
  'SYSTEMROOT',
  'PATH',
  'PATHEXT',
  'ComSpec',
  'TEMP',
  'TMP',
  'WINDIR',
] as const;

type ChildResult = {
  status: number;
  stdout: string;
  stderr: string;
};

/**
 * WHY: the child must not inherit the shell. A copied session secret or a loaded .env would
 * pass on a laptop and fail in CI. Windows cannot start node.exe without SystemRoot, so only
 * those operating-system paths are copied. FSMS_SKIP_DOTENV stops server.ts opening .env.
 */
function environmentForChild(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...testEnv, FSMS_SKIP_DOTENV: '1' };
  for (const key of osEnvKeys) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * WHY: server.ts checks its settings as soon as it is imported. Importing it here would exit
 * the test runner whenever .env is missing. The child carries testEnv, so that failure looks
 * the same on every machine and the assertion sees the exit code instead of dying first.
 */
function runShutdownChild(): Promise<ChildResult> {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), childFlag], {
    env: environmentForChild(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    // WHY: a cold import of server.ts loads sharp and Argon2. Fifteen seconds killed a
    // Windows child that later exited 0, which looked like a shutdown hang.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('shutdown child timed out'));
    }, 60_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({
        status: status ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

/**
 * WHY: the shutdown order has to be checked without opening a port or a database. A fake
 * server and pool record the calls, which is the failure a real signal handler could hide.
 */
async function assertShutdownOrder(): Promise<void> {
  const { shutdownServer } = await import('../src/server.ts');
  const messages: string[] = [];
  let closed = false;
  let ended = false;
  let exitCode: number | undefined;

  shutdownServer({
    signal: 'SIGTERM',
    server: {
      close: (callback) => {
        closed = true;
        callback();
      },
    },
    pool: {
      end: async () => {
        ended = true;
      },
    },
    logger: {
      info: (object: unknown, message?: unknown) => {
        messages.push(typeof object === 'string' ? object : String(message ?? ''));
      },
      error: (message: unknown) => {
        messages.push(typeof message === 'string' ? message : 'error');
      },
      flush: (callback?: () => void) => {
        callback?.();
      },
    },
    exit: (code) => {
      exitCode = code;
    },
  });

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(closed, true);
  assert.equal(ended, true);
  assert.deepEqual(messages, ['shutting down', 'shutdown complete']);
  assert.equal(exitCode, 0);
}

if (process.argv.includes(childFlag)) {
  assertShutdownOrder().then(
    () => {
      process.exit(0);
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : 'shutdown child failed');
      process.exit(1);
    },
  );
} else {
  describe('shutdownServer', () => {
    it('stops accepting, closes the pool, then exits 0', async () => {
      const result = await runShutdownChild();
      const leaked =
        result.stdout.includes(testEnv.SESSION_SECRET) ||
        result.stderr.includes(testEnv.SESSION_SECRET) ||
        result.stdout.includes(testEnv.TOTP_ENCRYPTION_KEY) ||
        result.stderr.includes(testEnv.TOTP_ENCRYPTION_KEY);
      assert.equal(leaked, false);
      assert.equal(result.stderr.includes('Invalid environment'), false);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    });
  });
}
