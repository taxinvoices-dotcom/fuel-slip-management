import { randomUUID } from 'node:crypto';
import { CreateBucketCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import type { Express } from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import { createPhotoStorage, type PhotoStorage } from '../src/modules/storage/s3.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
const HOUR = 60 * 60 * 1000;
const BUCKET = 'fuel-slips';
const MINIO_KEY = 'local:qrEicnb6csfWU2/HnWfIRCz3g0mGGXWqbrG5ONZyHig=';

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * HOUR,
};

const PUBLIC_KEYS = ['amount', 'businessDate', 'fuelType', 'id', 'status', 'uploadedAt'];

describe('slip upload and reads', () => {
  let postgres: StartedPostgreSqlContainer;
  let minio: StartedTestContainer;
  let pool: Pool;
  let s3: S3Client;
  let storage: PhotoStorage;
  let app: Express;
  let closeSession: (() => void) | undefined;
  let passwordHash = '';
  let driverId = '';
  let otherDriverId = '';
  let financeId = '';
  let adminId = '';
  let vehicleA = '';
  let vehicleB = '';
  let driverCookie = '';
  let otherCookie = '';
  let financeCookie = '';
  let adminCookie = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    postgres = await new PostgreSqlContainer('postgres:16').start();
    await runMigrations(postgres.getConnectionUri(), 'up');
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    minio = await new GenericContainer('pgsty/silo:latest')
      .withExposedPorts(9000)
      .withEnvironment({
        MINIO_ROOT_USER: 'fsms',
        MINIO_ROOT_PASSWORD: 'fsms_dev_secret',
        MINIO_KMS_SECRET_KEY: MINIO_KEY,
      })
      .withCommand(['server', '/data'])
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000).forStatusCode(200))
      .withStartupTimeout(120_000)
      .start();
    const endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    storage = createPhotoStorage({
      endpoint,
      region: 'af-south-1',
      bucket: BUCKET,
      accessKey: 'fsms',
      secretKey: 'fsms_dev_secret',
    });
    s3 = new S3Client({
      region: 'af-south-1',
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: 'fsms', secretAccessKey: 'fsms_dev_secret' },
    });
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
    const sessions = createSession(pool, settings);
    closeSession = () => {
      sessions.close();
    };
    app = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, { db: pool, totpKey: TOTP_KEY, storage });
      },
    });
    driverId = await insertUser('Driver One', 'driver.slips@example.com', 'driver');
    otherDriverId = await insertUser('Driver Two', 'driver.other@example.com', 'driver');
    financeId = await insertUser('Finance One', 'finance.slips@example.com', 'finance');
    adminId = await insertUser('Admin One', 'admin.slips@example.com', 'admin');
    vehicleA = await insertVehicle('CA10001');
    vehicleB = await insertVehicle('CA10002');
    driverCookie = await login('driver.slips@example.com', '203.0.113.10');
    otherCookie = await login('driver.other@example.com', '203.0.113.11');
    financeCookie = await login('finance.slips@example.com', '203.0.113.12');
    adminCookie = await login('admin.slips@example.com', '203.0.113.13');
    await markMfaVerified(financeId);
    await markMfaVerified(adminId);
  }, 180_000);

  afterAll(async () => {
    closeSession?.();
    await pool?.end();
    await postgres?.stop();
    await minio?.stop();
  });

  async function insertUser(
    name: string,
    email: string,
    role: 'driver' | 'finance' | 'admin',
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO users (name, email, role, password_hash, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, true, false)
       RETURNING id`,
      [name, email, role, passwordHash],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error('user insert returned no id');
    }
    return id;
  }

  async function insertVehicle(registration: string): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO vehicles (registration) VALUES ($1) RETURNING id`,
      [registration],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new Error('vehicle insert returned no id');
    }
    return id;
  }

  async function login(email: string, ip: string): Promise<string> {
    const response = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('X-Forwarded-For', ip)
      .send({ email, password: PASSWORD });
    expect(response.status).toBe(200);
    const header = response.headers['set-cookie'];
    const line = Array.isArray(header) ? header[0] : header;
    expect(typeof line).toBe('string');
    return (line ?? '').split(';')[0] ?? '';
  }

  async function markMfaVerified(userId: string): Promise<void> {
    const updated = await pool.query(
      `UPDATE "session"
       SET sess = jsonb_set(sess::jsonb, '{user,mfaVerified}', 'true'::jsonb)::json
       WHERE sess->'user'->>'id' = $1`,
      [userId],
    );
    expect(updated.rowCount).toBeGreaterThan(0);
  }

  function photo(seed: number): Promise<Buffer> {
    // WHY: a flat colour becomes the same jpeg after quality 80, so two fixtures would
    // look like the same photo. Noise keeps each seed a different checksum.
    const width = 48;
    const height = 36;
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 3;
        raw[offset] = (seed * 17 + x * 13) % 256;
        raw[offset + 1] = (seed * 29 + y * 11) % 256;
        raw[offset + 2] = (seed + x * y) % 256;
      }
    }
    return sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg()
      .toBuffer();
  }

  function postSlip(
    cookie: string,
    fields: Record<string, string>,
    body: Buffer | undefined,
    target: Express = app,
  ) {
    const call = request(target)
      .post('/api/slips')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', cookie);
    for (const [key, value] of Object.entries(fields)) {
      call.field(key, value);
    }
    if (body) {
      call.attach('photo', body, 'slip.jpg');
    }
    return call;
  }

  function slipFields(amount: string, extra: Record<string, string> = {}): Record<string, string> {
    return {
      amount,
      fuelType: 'diesel',
      idempotencyKey: randomUUID(),
      ...extra,
    };
  }

  async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
    const result = await pool.query<{ n: number }>(sql, [...params]);
    return result.rows[0]?.n ?? 0;
  }

  async function photoKeyFor(id: string): Promise<string> {
    const result = await pool.query<{ photo_key: string }>(
      `SELECT photo_key FROM fuel_slips WHERE id = $1`,
      [id],
    );
    const key = result.rows[0]?.photo_key;
    if (!key) {
      throw new Error('slip has no photo key');
    }
    return key;
  }

  async function objectExists(key: string): Promise<boolean> {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  it('stores a slip and returns the public fields', async () => {
    const response = await postSlip(driverCookie, slipFields('55.5'), await photo(1));
    expect(response.status).toBe(201);
    expect(Object.keys(response.body).sort()).toEqual(PUBLIC_KEYS);
    expect(response.body.amount).toBe('55.50');
    expect(response.body.fuelType).toBe('diesel');
    expect(response.body.status).toBe('submitted');
    const businessDate = await pool.query<{ d: string }>(
      `SELECT (now() AT TIME ZONE 'Africa/Johannesburg')::date::text AS d`,
    );
    expect(response.body.businessDate).toBe(businessDate.rows[0]?.d);
    expect(JSON.stringify(response.body)).not.toContain('photo');

    const key = await photoKeyFor(response.body.id);
    expect(JSON.stringify(response.body)).not.toContain(key);
    expect(await objectExists(key)).toBe(true);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1 AND action = 'slip_created'`,
        [response.body.id],
      ),
    ).toBe(1);
    const outbox = await pool.query<{ payload: { slipId?: string } }>(
      `SELECT payload FROM notification_outbox WHERE payload->>'slipId' = $1`,
      [response.body.id],
    );
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0]?.payload).toEqual({ slipId: response.body.id });
    const audit = await pool.query<{ after: unknown }>(
      `SELECT after FROM audit_log WHERE entity_id = $1 AND action = 'slip_created'`,
      [response.body.id],
    );
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain('photo');
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain(key);
  });

  it('returns the same slip for the same idempotency key', async () => {
    const key = randomUUID();
    const image = await photo(2);
    const first = await postSlip(driverCookie, slipFields('56', { idempotencyKey: key }), image);
    const second = await postSlip(driverCookie, slipFields('56', { idempotencyKey: key }), image);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(
      await count(`SELECT count(*)::int AS n FROM fuel_slips WHERE idempotency_key = $1`, [key]),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1 AND action = 'slip_created'`,
        [first.body.id],
      ),
    ).toBe(1);
  });

  it('keeps one row when twenty requests share an idempotency key', async () => {
    const key = randomUUID();
    const image = await photo(3);
    const fields = slipFields('40.00', { idempotencyKey: key });
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => postSlip(driverCookie, fields, image)),
    );
    for (const response of responses) {
      expect([200, 201]).toContain(response.status);
    }
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(
      await count(`SELECT count(*)::int AS n FROM fuel_slips WHERE idempotency_key = $1`, [key]),
    ).toBe(1);
    const id = responses.find((response) => response.status === 201)?.body.id;
    expect(
      await count(
        `SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1 AND action = 'slip_created'`,
        [id],
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM notification_outbox WHERE payload->>'slipId' = $1`,
        [id],
      ),
    ).toBe(1);
  });

  it('rejects amounts that are not a purchase', async () => {
    const image = await photo(4);
    const keys: string[] = [];
    for (const amount of ['0', '-1', '1.234', 'abc', '1e3']) {
      const idempotencyKey = randomUUID();
      keys.push(idempotencyKey);
      const response = await postSlip(driverCookie, slipFields(amount, { idempotencyKey }), image);
      expect(response.status, amount).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION');
    }
    expect(
      await count(
        `SELECT count(*)::int AS n FROM fuel_slips WHERE idempotency_key = ANY($1::uuid[])`,
        [keys],
      ),
    ).toBe(0);
  });

  it('rejects a missing photo and a file that is not an image', async () => {
    const missing = await postSlip(driverCookie, slipFields('12.00'), undefined);
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('MISSING_PHOTO');
    expect(missing.body.error.message).toBe('Choose a photo of the slip.');

    const fake = await postSlip(driverCookie, slipFields('12.10'), Buffer.from('not a photo'));
    expect(fake.status).toBe(415);
    expect(fake.body.error.code).toBe('UNSUPPORTED_MEDIA');
    expect(
      await count(`SELECT count(*)::int AS n FROM fuel_slips WHERE amount IN (12.00, 12.10)`),
    ).toBe(0);
  });

  it('asks before storing the same photo or the same amount', async () => {
    const image = await photo(30);
    const first = await postSlip(driverCookie, slipFields('70.00'), image);
    expect(first.status).toBe(201);
    const again = await postSlip(driverCookie, slipFields('71.00'), image);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('LIKELY_DUPLICATE');
    expect(again.body.error.message).toBe('Is this a new slip?');
    expect(again.body.error.id).toBe(first.body.id);
    expect(again.body.error.amount).toBe('70.00');
    expect(again.body.error.uploadedAt).toBe(first.body.uploadedAt);
    expect(JSON.stringify(again.body)).not.toContain('photo');

    const confirmed = await postSlip(
      driverCookie,
      slipFields('72.00', { confirmDuplicate: 'true' }),
      image,
    );
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.id).not.toBe(first.body.id);

    const onA = await postSlip(
      driverCookie,
      slipFields('80.00', { vehicleId: vehicleA }),
      await photo(40),
    );
    expect(onA.status).toBe(201);
    const onB = await postSlip(
      driverCookie,
      slipFields('80.00', { vehicleId: vehicleB }),
      await photo(41),
    );
    expect(onB.status).toBe(201);
    const sameAmount = await postSlip(
      driverCookie,
      slipFields('80.00', { vehicleId: vehicleA }),
      await photo(42),
    );
    expect(sameAmount.status).toBe(409);
    expect(sameAmount.body.error.id).toBe(onA.body.id);
    expect(sameAmount.body.error.amount).toBe('80.00');
    const allowed = await postSlip(
      driverCookie,
      slipFields('80.00', { vehicleId: vehicleA, confirmDuplicate: 'true' }),
      await photo(43),
    );
    expect(allowed.status).toBe(201);
  });

  it('ignores a client driver id and client timestamps', async () => {
    const response = await postSlip(
      driverCookie,
      slipFields('90.00', {
        driverId: otherDriverId,
        slipAt: '2000-01-01T00:00:00.000Z',
        uploadedAt: '2000-01-01T00:00:00.000Z',
      }),
      await photo(50),
    );
    expect(response.status).toBe(201);
    const row = await pool.query<{ driver_id: string; slip_at: Date }>(
      `SELECT driver_id, slip_at FROM fuel_slips WHERE id = $1`,
      [response.body.id],
    );
    expect(row.rows[0]?.driver_id).toBe(driverId);
    expect(row.rows[0]?.driver_id).not.toBe(otherDriverId);
    const slipAt = row.rows[0]?.slip_at;
    expect(slipAt).toBeInstanceOf(Date);
    expect(Math.abs(Date.now() - (slipAt?.getTime() ?? 0))).toBeLessThan(120_000);
  });

  it('lists the signed-in driver newest first and hides another driver', async () => {
    const older = await postSlip(driverCookie, slipFields('61.00'), await photo(61));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const newer = await postSlip(driverCookie, slipFields('62.00'), await photo(62));
    const theirs = await postSlip(otherCookie, slipFields('63.00'), await photo(63));
    expect(older.status).toBe(201);
    expect(newer.status).toBe(201);
    expect(theirs.status).toBe(201);

    const mine = await request(app)
      .get('/api/slips/mine')
      .query({ driverId: otherDriverId })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(mine.status).toBe(200);
    expect(mine.body.slips[0].id).toBe(newer.body.id);
    expect(mine.body.slips[1].id).toBe(older.body.id);
    expect(mine.body.slips.some((slip: { id: string }) => slip.id === theirs.body.id)).toBe(false);
    expect(Object.keys(mine.body.slips[0]).sort()).toEqual(
      [...PUBLIC_KEYS, 'vehicleRegistration'].sort(),
    );
    expect(mine.body.slips[0].vehicleRegistration).toBeNull();

    const other = await request(app)
      .get('/api/slips/mine')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', otherCookie);
    expect(other.body.slips.some((slip: { id: string }) => slip.id === newer.body.id)).toBe(false);
    expect(other.body.slips[0].id).toBe(theirs.body.id);

    const hidden = await request(app)
      .get(`/api/slips/${newer.body.id}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', otherCookie);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.code).toBe('NOT_FOUND');

    const owner = await request(app)
      .get(`/api/slips/${newer.body.id}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', driverCookie);
    expect(owner.status).toBe(200);
    expect(owner.body).toEqual({
      ...newer.body,
      vehicleRegistration: null,
      notes: null,
    });

    const finance = await request(app)
      .get(`/api/slips/${newer.body.id}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(finance.status).toBe(200);
    expect(finance.body.id).toBe(newer.body.id);
    const key = await photoKeyFor(newer.body.id);
    expect(JSON.stringify(finance.body)).not.toContain(key);

    const originalSign = storage.getSignedPhotoUrl.bind(storage);
    storage.getSignedPhotoUrl = async (photoKey, seconds) => {
      const viewed = await pool.query(
        `SELECT 1 FROM audit_log WHERE action = 'photo_viewed' AND entity_id = $1`,
        [newer.body.id],
      );
      expect(viewed.rowCount).toBe(1);
      return originalSign(photoKey, seconds);
    };
    try {
      const ownPhoto = await request(app)
        .get(`/api/slips/${newer.body.id}/photo-url`)
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', driverCookie);
      expect(ownPhoto.status).toBe(200);
      expect(ownPhoto.body.expiresInSeconds).toBe(60);
      expect(typeof ownPhoto.body.url).toBe('string');
      expect(Object.keys(ownPhoto.body).sort()).toEqual(['expiresInSeconds', 'url']);
      expect(ownPhoto.body.photoKey).toBeUndefined();
    } finally {
      storage.getSignedPhotoUrl = originalSign;
    }

    const otherPhoto = await request(app)
      .get(`/api/slips/${newer.body.id}/photo-url`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', otherCookie);
    expect(otherPhoto.status).toBe(404);
    expect(otherPhoto.body.error.code).toBe('NOT_FOUND');

    const admin = await request(app)
      .get(`/api/slips/${newer.body.id}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', adminCookie);
    expect(admin.status).toBe(200);
    expect(admin.body.id).toBe(newer.body.id);
  });

  it('pages twenty slips and continues from the cursor', async () => {
    await insertUser('Driver Page', 'driver.page@example.com', 'driver');
    const pagerCookie = await login('driver.page@example.com', '203.0.113.30');
    const ids: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const response = await postSlip(
        pagerCookie,
        slipFields(`${index + 1}.00`),
        await photo(100 + index),
      );
      expect(response.status).toBe(201);
      ids.push(response.body.id);
    }
    const first = await request(app)
      .get('/api/slips/mine')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', pagerCookie);
    expect(first.body.slips).toHaveLength(20);
    expect(typeof first.body.nextCursor).toBe('string');
    const times = first.body.slips.map((slip: { uploadedAt: string }) => slip.uploadedAt);
    expect(times).toEqual([...times].sort().reverse());
    const second = await request(app)
      .get('/api/slips/mine')
      .query({ cursor: first.body.nextCursor })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', pagerCookie);
    expect(second.body.slips).toHaveLength(1);
    expect(second.status).toBe(200);
    expect(second.body.nextCursor).toBeNull();
    const seen = [...first.body.slips, ...second.body.slips].map((slip: { id: string }) => slip.id);
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of ids) {
      expect(seen).toContain(id);
    }
  });

  it('removes the photo when the transaction fails', async () => {
    const puts: string[] = [];
    const deletes: string[] = [];
    const watched: PhotoStorage = {
      async putPhoto(key, body, contentType) {
        await storage.putPhoto(key, body, contentType);
        puts.push(key);
      },
      getSignedPhotoUrl(key, expiresInSeconds) {
        return storage.getSignedPhotoUrl(key, expiresInSeconds);
      },
      async deletePhoto(key) {
        deletes.push(key);
        await storage.deletePhoto(key);
      },
      listPhotos() {
        return storage.listPhotos();
      },
    };
    const sessions = createSession(pool, settings);
    const failApp = createApp({
      db: pool,
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      session: sessions.handle,
      mount: (expressApp) => {
        mountRoutes(expressApp, {
          db: pool,
          totpKey: TOTP_KEY,
          storage: watched,
          onInserted: async (client) => {
            await client.query('SELECT 1/0');
          },
        });
      },
    });
    try {
      const cookie = await request(failApp)
        .post('/api/auth/login')
        .set('Origin', TEST_APP_ORIGIN)
        .set('X-Forwarded-For', '203.0.113.20')
        .send({ email: 'driver.slips@example.com', password: PASSWORD });
      expect(cookie.status).toBe(200);
      const header = cookie.headers['set-cookie'];
      const line = Array.isArray(header) ? header[0] : header;
      const failCookie = (line ?? '').split(';')[0] ?? '';
      const beforeAudit = await count(
        `SELECT count(*)::int AS n FROM audit_log WHERE action = 'slip_created'`,
      );
      const beforeOutbox = await count(
        `SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'slip_uploaded'`,
      );
      const idempotencyKey = randomUUID();
      const response = await postSlip(
        failCookie,
        slipFields('91.00', { idempotencyKey }),
        await photo(91),
        failApp,
      );
      expect(response.status).toBe(500);
      expect(response.body.error.code).toBe('INTERNAL');
      expect(
        await count(`SELECT count(*)::int AS n FROM fuel_slips WHERE idempotency_key = $1`, [
          idempotencyKey,
        ]),
      ).toBe(0);
      expect(
        await count(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'slip_created'`),
      ).toBe(beforeAudit);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'slip_uploaded'`,
        ),
      ).toBe(beforeOutbox);
      expect(puts).toHaveLength(1);
      expect(deletes).toEqual(puts);
      const storedKey = puts[0];
      expect(storedKey).toBeDefined();
      expect(JSON.stringify(response.body)).not.toContain(storedKey);
      expect(await objectExists(storedKey ?? '')).toBe(false);
    } finally {
      sessions.close();
    }
  });
});
