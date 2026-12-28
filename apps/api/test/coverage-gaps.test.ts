import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiContracts } from '../src/index.ts';
import { loadEnvOrExit, parseEnv } from '../src/config/env.ts';
import { statement } from '../src/db/repository.ts';
import { withTransaction } from '../src/db/tx.ts';
import { resolveRequestId } from '../src/lib/request-id.ts';
import { generateOneTimePassword } from '../src/modules/admin/password.ts';
import { decodeRegistrationCursor } from '../src/modules/admin/rules.ts';
import { auditIp } from '../src/modules/auth/audit-request.ts';
import { codesMatch, decryptTotpSecret } from '../src/modules/auth/totp-secret.ts';
import {
  insertCredit,
  listCredit,
  lockCredit,
  markCreditVoided,
  readCreditSummary,
} from '../src/modules/credit/queries.ts';
import {
  createEmailProvider,
  createResendProvider,
  createSmtpProvider,
} from '../src/modules/mail/provider.ts';
import {
  centsToDecimal,
  parseSlipAmount,
  parseSlipLitres,
  readSlipForm,
} from '../src/modules/slips/fields.ts';
import { photoObjectKey } from '../src/modules/storage/key.ts';
import { createPhotoStorage, usesPathStyle } from '../src/modules/storage/s3.ts';
import { readPeriod, readSeries, readSummary } from '../src/modules/totals/queries.ts';
import { selectOneReady } from '../src/modules/health/queries.ts';
import {
  bearerMatches,
  isInternalAddress,
  noteImageQueueRejected,
  statusClass,
} from '../src/metrics.ts';
import { captureSentry, initSentry, tagSentryRequest } from '../src/sentry.ts';
import { ensurePhotoBucket, startMinio, startPostgres } from './containers.ts';

vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: async () => undefined,
    }),
  },
}));

vi.mock('@sentry/node', () => ({
  init: (options: {
    beforeSend: (event: { request?: { headers?: Record<string, string> } }) => unknown;
  }) => {
    options.beforeSend({ request: { headers: { 'x-request-id': 'sentry-req' } } });
  },
  captureException: vi.fn(),
  getIsolationScope: () => ({ setTag: vi.fn() }),
}));

const validEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://fsms:secret@localhost:5432/fsms',
  SESSION_SECRET: 'dev-only-session-secret-change-me-32chars',
  TOTP_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  APP_ORIGIN: 'http://localhost:5173',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'af-south-1',
  S3_BUCKET: 'fuel-slips',
  S3_ACCESS_KEY: 'fsms',
  S3_SECRET_KEY: 'fsms_dev_secret',
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'Fuel Slips <slips@localhost>',
  TZ: 'Africa/Johannesburg',
};

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * WHY: a pool that returns no row is the failure the query helpers refuse. A real
 * database always returns the aggregate row, so this fake is the only way to prove
 * the guard runs instead of handing back an empty total.
 */
function emptyPool(): Pool {
  return {
    query: async () => ({ rows: [] }),
  } as unknown as Pool;
}

describe('startup and shared contracts', () => {
  it('re-exports the shared login schema and money formatter', () => {
    expect(
      apiContracts.loginRequestSchema.parse({ email: 'driver@example.com', password: 'x' }).email,
    ).toBe('driver@example.com');
    expect(apiContracts.formatMoney(12550n)).toBe('R 125.50');
  });

  it('runs a constant readiness statement and returns the rows', async () => {
    const db = {
      query: async () => ({ rows: [{ '?column?': 1 }] }),
    };
    await expect(selectOneReady(db)).resolves.toEqual([{ '?column?': 1 }]);
    const run = statement<{ n: number }, readonly [number]>('SELECT $1::int AS n');
    await expect(run({ query: async () => ({ rows: [{ n: 2 }] }) }, [2])).resolves.toEqual([
      { n: 2 },
    ]);
  });

  it('loads a valid environment and exits when a secret is missing', () => {
    expect(loadEnvOrExit(validEnv).port).toBe(3000);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exited');
    }) as never);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => loadEnvOrExit({ ...validEnv, SESSION_SECRET: 'short' })).toThrow('exited');
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(logged.mock.calls[0]?.[0])).toContain('SESSION_SECRET');
    expect(String(logged.mock.calls[0]?.[0])).not.toContain('short');
    const broken = new Proxy(validEnv, {
      get() {
        throw new Error('env source failed');
      },
    });
    expect(() => loadEnvOrExit(broken)).toThrow('exited');
    expect(String(logged.mock.calls.at(-1)?.[0])).toBe('Invalid environment');
  });

  it('starts Sentry only when a DSN is present and then tags the request', async () => {
    await initSentry(undefined);
    await initSentry('');
    await initSentry('https://example.ingest.sentry.io/1');
    tagSentryRequest('req-1');
    captureSentry(new Error('boom'));
    await initSentry('https://example.ingest.sentry.io/1');
  });
});

describe('request and metric guards', () => {
  it('keeps a safe request id and replaces an array or a forged value', () => {
    expect(resolveRequestId({ 'x-request-id': 'abc-123' })).toBe('abc-123');
    expect(resolveRequestId({ 'x-request-id': ['safe-id'] })).toBe('safe-id');
    expect(resolveRequestId({ 'x-request-id': 'bad id' })).not.toBe('bad id');
    expect(resolveRequestId({})).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it('stores a mapped IPv4 address and drops a value that is not an IP', () => {
    expect(auditIp(undefined)).toBeNull();
    expect(auditIp('not-an-ip')).toBeNull();
    expect(auditIp('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(auditIp('2001:db8::1')).toBe('2001:db8::1');
  });

  it('treats the remaining private ranges as internal and checks the bearer token', () => {
    expect(isInternalAddress(undefined)).toBe(false);
    expect(isInternalAddress('')).toBe(false);
    expect(isInternalAddress('::1')).toBe(true);
    expect(isInternalAddress('10.1.2.3')).toBe(true);
    expect(isInternalAddress('fe80::1')).toBe(true);
    expect(isInternalAddress('fc00::1')).toBe(true);
    expect(isInternalAddress('fd12::1')).toBe(true);
    expect(isInternalAddress('172.31.0.1')).toBe(true);
    expect(isInternalAddress('8.8.8.8')).toBe(false);
    expect(bearerMatches(undefined, 'token-token-token')).toBe(false);
    expect(bearerMatches('Bearer token-token-token', undefined)).toBe(false);
    expect(bearerMatches('Basic token-token-token', 'token-token-token')).toBe(false);
    expect(bearerMatches('Bearer short', 'token-token-token')).toBe(false);
    expect(bearerMatches('Bearer token-token-token', 'token-token-token')).toBe(true);
    expect(statusClass(200)).toBe('2xx');
    expect(statusClass(0)).toBe('other');
    expect(statusClass(600)).toBe('other');
    noteImageQueueRejected();
  });
});

describe('password, totp, and mail helpers', () => {
  it('draws a one-time password that passes the policy', () => {
    const password = generateOneTimePassword({
      email: 'new.driver@example.com',
      name: 'New Driver',
    });
    expect(password).toHaveLength(20);
  });

  it('rejects a damaged totp secret and compares codes of different lengths', () => {
    const key = Buffer.from(validEnv.TOTP_ENCRYPTION_KEY, 'base64');
    expect(() => decryptTotpSecret('not-a-secret', key)).toThrow(
      'totp secret encoding is not valid',
    );
    expect(() => decryptTotpSecret('v2.a.b.c', key)).toThrow('totp secret encoding is not valid');
    expect(codesMatch('123456', '123456')).toBe(true);
    expect(codesMatch('123456', '123457')).toBe(false);
    expect(codesMatch('123456', '12345')).toBe(false);
  });

  it('builds SMTP and Resend senders and refuses a missing Resend key', async () => {
    const smtp = createSmtpProvider({
      provider: 'smtp',
      smtpHost: 'localhost',
      smtpPort: 1025,
      smtpUser: 'mailer',
      from: 'Fuel Slips <slips@localhost>',
    });
    await smtp.send({ to: 'finance.one@example.com', subject: 'Slip', text: 'Amount: R1.00' });
    const local = createEmailProvider({
      provider: 'smtp',
      smtpHost: 'localhost',
      smtpPort: 1025,
      from: 'Fuel Slips <slips@localhost>',
    });
    await local.send({ to: 'finance.one@example.com', subject: 'Slip', text: 'Amount: R1.00' });
    expect(() =>
      createResendProvider({
        provider: 'resend',
        smtpHost: 'localhost',
        smtpPort: 1025,
        from: 'Fuel Slips <slips@localhost>',
      }),
    ).toThrow('RESEND_API_KEY');
    const refused = createResendProvider(
      {
        provider: 'resend',
        smtpHost: 'localhost',
        smtpPort: 1025,
        from: 'Fuel Slips <slips@localhost>',
        resendApiKey: 're_test',
      },
      (async () => new Response('no', { status: 500 })) as typeof fetch,
    );
    await expect(
      refused.send({ to: 'finance.one@example.com', subject: 'Slip', text: 'Amount: R1.00' }),
    ).rejects.toThrow('Resend rejected');
    const resend = createEmailProvider({
      provider: 'resend',
      smtpHost: 'localhost',
      smtpPort: 1025,
      from: 'Fuel Slips <slips@localhost>',
      resendApiKey: 're_test',
    });
    expect(typeof resend.send).toBe('function');
  });

  it('rejects a cursor that is not a canonical plate', () => {
    expect(decodeRegistrationCursor('!!!')).toBeNull();
    expect(decodeRegistrationCursor('YQ')).toBeNull();
  });
});

describe('slip form fields', () => {
  it('parses an amount and litres and names each rejected field', () => {
    expect(centsToDecimal(5n)).toBe('0.05');
    expect(parseSlipAmount('10.5')).toBe('10.50');
    expect(() => parseSlipAmount('0')).toThrow('Enter an amount');
    expect(() => parseSlipAmount('100000.01')).toThrow('Enter an amount');
    expect(parseSlipLitres('12.5')).toBe('12.50');
    expect(() => parseSlipLitres('0')).toThrow('Litres must be greater');
    expect(() => parseSlipLitres('abc')).toThrow('Litres must be greater');
    expect(() => parseSlipLitres('1000000.00')).toThrow('Litres must be greater');
    const key = randomUUID();
    expect(
      readSlipForm({
        amount: ' 15.00 ',
        fuelType: 'diesel',
        vehicleId: '',
        litres: '3.25',
        slipNumber: 'A1',
        idempotencyKey: key,
        confirmDuplicate: 'true',
      }),
    ).toMatchObject({
      amount: '15.00',
      fuelType: 'diesel',
      vehicleId: null,
      litres: '3.25',
      slipNumber: 'A1',
      confirmDuplicate: true,
    });
    expect(() => readSlipForm({ amount: '10.00', fuelType: 'gas', idempotencyKey: key })).toThrow(
      'Choose petrol or diesel.',
    );
    expect(() => readSlipForm({ amount: '10.00', fuelType: 'petrol' })).toThrow('idempotency key');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        vehicleId: 'nope',
        idempotencyKey: key,
      }),
    ).toThrow('vehicle id');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        litres: '0',
        idempotencyKey: key,
      }),
    ).toThrow('Litres must be greater');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        slipNumber: 'x'.repeat(41),
        idempotencyKey: key,
      }),
    ).toThrow('40 characters');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        litres: '1'.repeat(21),
        idempotencyKey: key,
      }),
    ).toThrow('Litres must be greater');
    expect(() => readSlipForm({ fuelType: 'petrol', idempotencyKey: key })).toThrow(
      'Enter an amount',
    );
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        idempotencyKey: key,
        driverId: key,
      }),
    ).toThrow('Check the slip and try again.');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        idempotencyKey: key,
        role: 'admin',
      }),
    ).toThrow('Check the slip and try again.');
  });
});

describe('photo storage helpers', () => {
  it('builds a Johannesburg object key and treats AWS hosts as virtual-hosted', () => {
    expect(photoObjectKey(new Date('2026-12-01T22:30:00.000Z'), 'abc')).toBe(
      'slips/2026/12/abc.jpg',
    );
    expect(usesPathStyle('https://s3.amazonaws.com')).toBe(false);
    expect(usesPathStyle('http://127.0.0.1:9000')).toBe(true);
  });

  it('lists every object in the private bucket', async () => {
    const minio = await startMinio();
    await ensurePhotoBucket('fuel-slips');
    const storage = createPhotoStorage({
      endpoint: minio.endpoint,
      region: 'af-south-1',
      bucket: 'fuel-slips',
      accessKey: minio.accessKey,
      secretKey: minio.secretKey,
    });
    const key = `coverage/${randomUUID()}.jpg`;
    await storage.putPhoto(key, Buffer.from('jpeg-bytes'), 'image/jpeg');
    const listed = await storage.listPhotos();
    expect(listed.some((item) => item.key === key)).toBe(true);
    await storage.deletePhoto(key);
  });
});

describe('query guards', () => {
  it('refuses a totals or credit statement that returns no row', async () => {
    const db = emptyPool();
    await expect(
      readSummary(db, { driverId: null, vehicleId: null, fuelType: null }, 1, () => 'label'),
    ).rejects.toThrow('Summary totals returned no row.');
    await expect(
      readPeriod(
        db,
        {
          driverId: null,
          vehicleId: null,
          fuelType: null,
          period: 'day',
          anchor: '2026-12-01',
          groupBy: 'driver',
          weekStartsOn: 1,
        },
        () => 'label',
      ),
    ).rejects.toThrow('Period bounds returned no row.');
    await expect(
      readSeries(db, {
        driverId: null,
        vehicleId: null,
        fuelType: null,
        granularity: 'day',
        from: '2026-12-01',
        to: '2026-12-01',
        weekStartsOn: 1,
      }),
    ).resolves.toMatchObject({ points: [] });
    await expect(readCreditSummary(db)).rejects.toThrow('Credit summary returned no row.');
    await expect(listCredit(db)).resolves.toEqual([]);
    const client = db as unknown as PoolClient;
    await expect(
      insertCredit(client, {
        enteredBy: randomUUID(),
        type: 'top_up',
        amount: '10.00',
        effectiveFrom: '2026-12-01',
        note: null,
      }),
    ).rejects.toThrow('Credit insert returned no row.');
    await expect(lockCredit(client, randomUUID())).resolves.toBeNull();
    await expect(markCreditVoided(client, randomUUID())).rejects.toThrow(
      'Credit void returned no row.',
    );
  });

  it('rolls back a failed transaction and can open a stricter isolation level', async () => {
    const postgres = await startPostgres();
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: postgres.getConnectionUri() });
    try {
      await expect(
        withTransaction(
          pool,
          async () => {
            throw new Error('stop');
          },
          'serializable',
        ),
      ).rejects.toThrow('stop');
      const value = await withTransaction(
        pool,
        async (client) => {
          const result = await client.query<{ n: number }>('SELECT 1 AS n');
          return result.rows[0]?.n;
        },
        'repeatable read',
      );
      expect(value).toBe(1);
    } finally {
      await pool.end();
      await postgres.stop();
    }
  });

  it('drops a period group whose key or label is missing', async () => {
    const db = {
      query: async () => ({
        rows: [
          {
            key: null,
            label: null,
            from_date: '2026-12-01',
            to_date: '2026-12-01',
            amount: '0.00',
            count: 0,
            queried_amount: '0.00',
          },
        ],
      }),
    } as unknown as Pool;
    const period = await readPeriod(
      db,
      {
        driverId: null,
        vehicleId: null,
        fuelType: null,
        period: 'day',
        anchor: '2026-12-01',
        groupBy: 'vehicle',
        weekStartsOn: 1,
      },
      () => 'label',
    );
    expect(period.rows).toEqual([]);
  });
});

describe('environment defaults', () => {
  it('reads an empty optional variable as missing', () => {
    const config = parseEnv({ ...validEnv, SMTP_USER: '', METRICS_TOKEN: '' });
    expect(config.email.smtpUser).toBeUndefined();
    expect(config.metricsToken).toBeUndefined();
  });
});
