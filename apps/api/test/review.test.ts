import { randomUUID } from 'node:crypto';
import { parseMoney } from '@fsms/shared';
import { startPostgres, type TestPostgres } from './containers.ts';
import type { Express } from 'express';
import ExcelJS from 'exceljs';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { createSession, type SessionSettings } from '../src/modules/auth/session.ts';
import {
  countSlipsPastRetention,
  deleteOrphanPhotos,
  msUntilRetentionSweep,
} from '../src/modules/storage/sweep.ts';
import type { PhotoStorage, StoredPhoto } from '../src/modules/storage/s3.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';

const PASSWORD = 'dev-fuel-slip';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
const HOUR = 60 * 60 * 1000;

const settings: SessionSettings = {
  sessionSecret: 'test-only-session-secret-change-me-32ch',
  cookieName: 'fsid',
  secureCookie: false,
  driverIdleMs: 12 * HOUR,
  driverAbsoluteMs: 7 * 24 * HOUR,
  staffIdleMs: 30 * 60 * 1000,
  staffAbsoluteMs: 8 * HOUR,
};

describe('finance slip review', () => {
  let postgres: TestPostgres;
  let pool: Pool;
  let app: Express;
  let closeSessions: (() => void) | undefined;
  let passwordHash = '';
  let driverId = '';
  let financeId = '';
  let vehicleId = '';
  let financeCookie = '';
  let driverCookie = '';
  const photos: StoredPhoto[] = [];
  const deletedKeys: string[] = [];

  const storage: PhotoStorage = {
    async putPhoto() {
      return undefined;
    },
    async deletePhoto(key) {
      deletedKeys.push(key);
    },
    async listPhotos() {
      return photos.map((item) => ({ ...item }));
    },
    async getSignedPhotoUrl(key) {
      const slip = await pool.query<{ id: string }>(
        `SELECT id FROM fuel_slips WHERE photo_key = $1`,
        [key],
      );
      const id = slip.rows[0]?.id;
      const seen = await pool.query(
        `SELECT 1 FROM audit_log WHERE action = 'photo_viewed' AND entity_id = $1`,
        [id],
      );
      if ((seen.rowCount ?? 0) < 1) {
        throw new Error('signed url before the audit row');
      }
      return `http://127.0.0.1:9000/${key}?signed=1`;
    },
  };

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    postgres = await startPostgres();
    pool = new Pool({ connectionString: postgres.getConnectionUri() });
    const sessions = createSession(pool, settings);
    closeSessions = () => {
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
    driverId = await insertUser('Driver Review', 'driver.review@example.com', 'driver');
    financeId = await insertUser('Finance Review', 'finance.review@example.com', 'finance');
    vehicleId = await insertVehicle('CA50001');
    financeCookie = await login('finance.review@example.com', '203.0.113.60');
    driverCookie = await login('driver.review@example.com', '203.0.113.61');
    await markMfaVerified(financeId);
  }, 180_000);

  afterAll(async () => {
    closeSessions?.();
    await pool?.end();
    await postgres?.stop();
  });

  beforeEach(async () => {
    photos.length = 0;
    deletedKeys.length = 0;
    await pool.query(`DELETE FROM fuel_slips WHERE photo_key LIKE 'review/%'`);
  });

  it('rejects a stale version and a correction with no reason, and keeps the old amount', async () => {
    const slip = await insertSlip({ amount: '5.00', at: '2026-06-01T10:00:00.000Z' });
    const stale = await request(app)
      .patch(`/api/finance/slips/${slip}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ amount: '9.00', reason: 'The photo shows nine rand.', expectedVersion: 4 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_VERSION');
    expect(stale.body.slip.version).toBe(1);
    expect(stale.body.slip.amount).toBe('5.00');

    const missing = await request(app)
      .patch(`/api/finance/slips/${slip}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ amount: '9.00', expectedVersion: 1 });
    expect(missing.status).toBe(400);

    const stored = await pool.query<{ amount: string; version: number }>(
      `SELECT trim(to_char(amount, 'FM999999999990.00')) AS amount, version FROM fuel_slips WHERE id = $1`,
      [slip],
    );
    expect(stored.rows[0]).toEqual({ amount: '5.00', version: 1 });
    const audit = await pool.query(
      `SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'slip_corrected'`,
      [slip],
    );
    expect(audit.rowCount).toBe(0);
  });

  it('lets one of two simultaneous corrections win and stores both amounts in the audit', async () => {
    const slip = await insertSlip({ amount: '5.00', at: '2026-06-02T10:00:00.000Z' });
    const [first, second] = await Promise.all([
      request(app)
        .patch(`/api/finance/slips/${slip}`)
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', financeCookie)
        .send({ amount: '11.00', reason: 'The photo shows eleven rand.', expectedVersion: 1 }),
      request(app)
        .patch(`/api/finance/slips/${slip}`)
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', financeCookie)
        .send({ amount: '22.00', reason: 'The photo shows twenty two rand.', expectedVersion: 1 }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = first.status === 200 ? first : second;
    const stored = await pool.query<{ amount: string; photo_key: string }>(
      `SELECT trim(to_char(amount, 'FM999999999990.00')) AS amount, photo_key FROM fuel_slips WHERE id = $1`,
      [slip],
    );
    expect(stored.rows[0]?.amount).toBe(winner.body.amount);
    expect(stored.rows[0]?.photo_key.startsWith('review/')).toBe(true);
    const audit = await pool.query<{
      before: { amount: string };
      after: { amount: string };
      reason: string;
    }>(
      `SELECT before, after, reason FROM audit_log WHERE entity_id = $1 AND action = 'slip_corrected'`,
      [slip],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0]?.before.amount).toBe('5.00');
    expect(audit.rows[0]?.after.amount).toBe(winner.body.amount);
    expect(audit.rows[0]?.reason.length).toBeGreaterThanOrEqual(5);
  });

  it('drops a voided slip from the totals and still returns the row', async () => {
    const slip = await insertSlip({ amount: '40.00', at: '2026-08-01T10:00:00.000Z' });
    expect((await dayTotal('2026-08-01')).amount).toBe('40.00');
    const voided = await request(app)
      .post(`/api/finance/slips/${slip}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'The photo is not a fuel slip.', expectedVersion: 1 });
    expect(voided.status).toBe(200);
    expect(voided.body.voidedAt).toEqual(expect.any(String));
    const voidAudit = await pool.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'slip_voided'`,
      [slip],
    );
    expect(voidAudit.rowCount).toBe(1);
    expect((await dayTotal('2026-08-01')).amount).toBe('0.00');
    const hidden = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-08-01', to: '2026-08-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(hidden.body.slips).toEqual([]);
    const shown = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-08-01', to: '2026-08-01', includeVoided: 'true' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(shown.body.slips.map((item: { id: string }) => item.id)).toEqual([slip]);
    expect(JSON.stringify(shown.body)).not.toContain('photoKey');
    expect(JSON.stringify(shown.body)).not.toContain('http://');
    const still = await pool.query(`SELECT 1 FROM fuel_slips WHERE id = $1`, [slip]);
    expect(still.rowCount).toBe(1);
  });

  it('returns each slip once while new slips are inserted between pages', async () => {
    const base = Date.parse('2026-03-01T00:00:00.000Z');
    const ids: string[] = [];
    for (let index = 0; index < 55; index += 1) {
      ids.push(
        await insertSlip({
          amount: '1.00',
          at: new Date(base + index * 1000).toISOString(),
          uploadedAt: new Date(base + index * 1000).toISOString(),
        }),
      );
    }
    const first = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-03-01', to: '2026-03-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(first.status).toBe(200);
    expect(first.body.slips).toHaveLength(50);
    const cursorSlip = first.body.slips[49] as { uploadedAt: string };
    const mid = await insertSlip({
      amount: '1.00',
      at: '2026-03-01T10:00:00.000Z',
      uploadedAt: new Date(Date.parse(cursorSlip.uploadedAt) - 1).toISOString(),
    });
    const newer = await insertSlip({
      amount: '1.00',
      at: '2026-03-01T10:00:00.000Z',
      uploadedAt: new Date(base + 100 * 1000).toISOString(),
    });
    const seen = first.body.slips.map((item: { id: string }) => item.id as string);
    let cursor = first.body.nextCursor as string;
    let guard = 0;
    while (cursor && guard < 5) {
      const page = await request(app)
        .get('/api/finance/slips')
        .query({ from: '2026-03-01', to: '2026-03-01', cursor })
        .set('Origin', TEST_APP_ORIGIN)
        .set('Cookie', financeCookie);
      expect(page.status).toBe(200);
      seen.push(...page.body.slips.map((item: { id: string }) => item.id as string));
      cursor = page.body.nextCursor;
      guard += 1;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([...ids, mid].sort());
    expect(seen).not.toContain(newer);
  });

  it('matches the export to the search total and neutralises a formula cell', async () => {
    await insertSlip({ amount: '10.10', at: '2026-07-01T10:00:00.000Z', slipNumber: 'A1' });
    await insertSlip({ amount: '0.20', at: '2026-07-01T11:00:00.000Z', slipNumber: 'A2' });
    await insertSlip({ amount: '1.00', at: '2026-07-01T12:00:00.000Z', slipNumber: '=1+1' });
    await insertSlip({
      amount: '9.00',
      at: '2026-07-01T13:00:00.000Z',
      slipNumber: 'VOID',
      voided: true,
    });
    const listed = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-07-01', to: '2026-07-01', includeFilteredTotal: 'true' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(listed.body.filteredTotal).toEqual({ amount: '11.30', count: 3 });
    expect((await dayTotal('2026-07-01')).amount).toBe('11.30');

    const csv = await request(app)
      .get('/api/finance/export')
      .query({ format: 'csv', from: '2026-07-01', to: '2026-07-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(csv.status).toBe(200);
    expect(csv.text.startsWith('\uFEFF')).toBe(true);
    expect(csv.text).toContain("'=1+1");
    expect(csv.text).not.toContain(',9.00,');
    const lines = csv.text
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\n')
      .slice(1);
    const summed = lines.reduce((total, line) => total + parseMoney(line.split(',')[5] ?? '0'), 0n);
    expect(decimal(summed)).toBe('11.30');

    const sheet = await request(app)
      .get('/api/finance/export')
      .query({ format: 'xlsx', from: '2026-07-01', to: '2026-07-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(sheet.status).toBe(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(sheet.body as unknown as ArrayBuffer);
    const values = workbook.getWorksheet('Slips')?.getSheetValues() ?? [];
    const flat = JSON.stringify(values);
    expect(flat).toContain("'=1+1");
    expect(flat).toContain('10.10');

    const pdf = await request(app)
      .get('/api/finance/export')
      .query({ format: 'pdf', from: '2026-07-01', to: '2026-07-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(pdf.status).toBe(200);
    const pdfRaw = Buffer.isBuffer(pdf.body) ? pdf.body.toString('latin1') : String(pdf.text ?? '');
    const pdfText = [...pdfRaw.matchAll(/<([0-9A-Fa-f]+)>/g)]
      .map((match) => Buffer.from(match[1] ?? '', 'hex').toString('latin1'))
      .join('');
    expect(pdfText).toContain('11.30');
    expect(pdfText).toContain('slip photographs');
    const exported = await pool.query(
      `SELECT after->>'rowCount' AS count FROM audit_log WHERE action = 'export_created' ORDER BY id DESC LIMIT 1`,
    );
    expect(exported.rows[0]?.count).toBe('3');
  });

  it('audits a photo view before the signed url is returned', async () => {
    const slip = await insertSlip({ amount: '3.00', at: '2026-07-02T10:00:00.000Z' });
    const detail = await request(app)
      .get(`/api/finance/slips/${slip}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(detail.status).toBe(200);
    expect(detail.body.photoKey).toBeUndefined();
    const marked = await request(app)
      .post(`/api/finance/slips/${slip}/status`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ status: 'verified', expectedVersion: 1 });
    expect(marked.status).toBe(200);
    const changed = await pool.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'slip_status_changed'`,
      [slip],
    );
    expect(changed.rowCount).toBe(1);
    const viewed = await pool.query(
      `SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'slip_viewed'`,
      [slip],
    );
    expect(viewed.rowCount).toBe(1);
    const photo = await request(app)
      .get(`/api/finance/slips/${slip}/photo-url`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(photo.status).toBe(200);
    expect(photo.body.expiresInSeconds).toBe(60);
    expect(photo.body.url).toContain('signed=1');
  });

  it('lists who changed a slip, what changed, and why', async () => {
    const slip = await insertSlip({ amount: '5.00', at: '2026-06-03T10:00:00.000Z' });
    const corrected = await request(app)
      .patch(`/api/finance/slips/${slip}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ amount: '9.00', reason: 'The photo shows nine rand.', expectedVersion: 1 });
    expect(corrected.status).toBe(200);
    const history = await request(app)
      .get(`/api/finance/slips/${slip}/history`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(history.status).toBe(200);
    expect(history.body.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'slip_corrected',
          reason: 'The photo shows nine rand.',
          before: expect.objectContaining({ amount: '5.00' }),
          after: expect.objectContaining({ amount: '9.00' }),
        }),
      ]),
    );
    expect(JSON.stringify(history.body)).not.toContain('@example.com');
  });

  it('rejects a finance search, export, and correction that cannot be read', async () => {
    const backwards = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-12-07', to: '2026-12-01' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(backwards.status).toBe(400);
    const bothAmounts = await request(app)
      .get('/api/finance/slips')
      .query({ amountExact: '10.00', amountMin: '1.00' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(bothAmounts.status).toBe(400);
    const badFuel = await request(app)
      .get('/api/finance/slips')
      .query({ fuelType: 'gas' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badFuel.status).toBe(400);
    const badExport = await request(app)
      .get('/api/finance/export')
      .query({ format: 'doc' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badExport.status).toBe(400);
    const slipId = await insertSlip({ amount: '8.00', at: '2026-06-02T10:00:00.000Z' });
    const emptyPatch = await request(app)
      .patch(`/api/finance/slips/${slipId}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'Need a field', expectedVersion: 1 });
    expect(emptyPatch.status).toBe(400);
    const badTime = await request(app)
      .patch(`/api/finance/slips/${slipId}`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ slipAt: 'yesterday', reason: 'Need a field', expectedVersion: 1 });
    expect(badTime.status).toBe(400);
    const missing = await request(app)
      .get('/api/finance/slips/not-a-uuid')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(missing.status).toBe(404);

    const badDay = await request(app)
      .get('/api/finance/slips')
      .query({ from: '2026-02-31' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badDay.status).toBe(400);
    const badDriver = await request(app)
      .get('/api/finance/slips')
      .query({ driverId: 'nope' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badDriver.status).toBe(400);
    const badStatus = await request(app)
      .get('/api/finance/slips')
      .query({ status: 'lost' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badStatus.status).toBe(400);
    const badVoidFlag = await request(app)
      .get('/api/finance/slips')
      .query({ includeVoided: 'yes' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badVoidFlag.status).toBe(400);
    const badTotalFlag = await request(app)
      .get('/api/finance/slips')
      .query({ includeFilteredTotal: 'yes' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badTotalFlag.status).toBe(400);
    const longNumber = await request(app)
      .get('/api/finance/slips')
      .query({ slipNumber: 'x'.repeat(41) })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(longNumber.status).toBe(400);
    const ranged = await request(app)
      .get('/api/finance/slips')
      .query({ amountMin: '1.00', amountMax: '20.00', includeFilteredTotal: 'true' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(ranged.status).toBe(200);
    const badCursor = await request(app)
      .get('/api/finance/slips')
      .query({ cursor: 'not-a-cursor' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(badCursor.status).toBe(400);

    const absent = '11111111-1111-4111-8111-111111111111';
    const missingVoid = await request(app)
      .post(`/api/finance/slips/${absent}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'No such slip here.', expectedVersion: 1 });
    expect(missingVoid.status).toBe(404);
    const staleVoid = await request(app)
      .post(`/api/finance/slips/${slipId}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'Wrong version for void.', expectedVersion: 9 });
    expect(staleVoid.status).toBe(409);
    const firstVoid = await request(app)
      .post(`/api/finance/slips/${slipId}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'The photo is not a slip.', expectedVersion: 1 });
    expect(firstVoid.status).toBe(200);
    const againVoid = await request(app)
      .post(`/api/finance/slips/${slipId}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'Trying the void again.', expectedVersion: 2 });
    expect(againVoid.status).toBe(409);
    const badVoidBody = await request(app)
      .post(`/api/finance/slips/${slipId}/void`)
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie)
      .send({ reason: 'no' });
    expect(badVoidBody.status).toBe(400);
  });

  it('refuses every finance slip route to a driver', async () => {
    const id = randomUUID();
    const calls = [
      request(app).get('/api/finance/slips'),
      request(app).get(`/api/finance/slips/${id}`),
      request(app).get(`/api/finance/slips/${id}/photo-url`),
      request(app).get(`/api/finance/slips/${id}/history`),
      request(app).post(`/api/finance/slips/${id}/status`).send({}),
      request(app).patch(`/api/finance/slips/${id}`).send({}),
      request(app).post(`/api/finance/slips/${id}/void`).send({}),
      request(app).get('/api/finance/export').query({ format: 'csv' }),
    ];
    for (const call of calls) {
      const response = await call.set('Origin', TEST_APP_ORIGIN).set('Cookie', driverCookie);
      expect(response.status).toBe(403);
    }
  });

  it('deletes orphan photos older than a day and only flags old slips', async () => {
    const kept = `review/${randomUUID()}.jpg`;
    await insertSlip({ amount: '2.00', at: '2010-01-01T10:00:00.000Z', photoKey: kept });
    photos.push(
      { key: 'review/orphan-old.jpg', lastModified: new Date(Date.now() - 48 * HOUR) },
      { key: kept, lastModified: new Date(Date.now() - 48 * HOUR) },
      { key: 'review/orphan-new.jpg', lastModified: new Date(Date.now() - HOUR) },
    );
    const deleted = await deleteOrphanPhotos(pool, storage);
    expect(deleted).toBe(1);
    expect(deletedKeys).toEqual(['review/orphan-old.jpg']);
    const flagged = await countSlipsPastRetention(pool, 5);
    expect(flagged).toBe(1);
    const still = await pool.query(`SELECT 1 FROM fuel_slips WHERE photo_key = $1`, [kept]);
    expect(still.rowCount).toBe(1);
    const noon = Date.UTC(2026, 11, 18, 12, 0, 0);
    expect(msUntilRetentionSweep(noon)).toBe(Date.UTC(2026, 11, 19, 0, 0, 0) - noon);
  });

  async function insertUser(
    name: string,
    email: string,
    role: 'driver' | 'finance',
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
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

  async function insertVehicle(registration: string): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO vehicles (registration) VALUES ($1) RETURNING id`,
      [registration],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) {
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

  async function insertSlip(input: {
    amount: string;
    at: string;
    uploadedAt?: string;
    slipNumber?: string;
    voided?: boolean;
    photoKey?: string;
  }): Promise<string> {
    const inserted = await pool.query<{ id: string }>(
      `INSERT INTO fuel_slips (
         driver_id, vehicle_id, fuel_type, amount, slip_at, uploaded_at, photo_key, photo_checksum,
         photo_bytes, idempotency_key, slip_number
       )
       VALUES ($1, $2, 'petrol', $3::numeric, $4, $5, $6, $7, 1200, $8, $9)
       RETURNING id`,
      [
        driverId,
        vehicleId,
        input.amount,
        input.at,
        input.uploadedAt ?? input.at,
        input.photoKey ?? `review/${randomUUID()}.jpg`,
        (randomUUID() + randomUUID()).replace(/-/g, ''),
        randomUUID(),
        input.slipNumber ?? null,
      ],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) {
      throw new Error('slip insert returned no id');
    }
    if (input.voided) {
      await pool.query(`UPDATE fuel_slips SET voided_at = now() WHERE id = $1`, [id]);
    }
    return id;
  }

  async function dayTotal(anchor: string): Promise<{ amount: string }> {
    const response = await request(app)
      .get('/api/finance/totals')
      .query({ period: 'day', anchor, groupBy: 'none' })
      .set('Origin', TEST_APP_ORIGIN)
      .set('Cookie', financeCookie);
    expect(response.status).toBe(200);
    return { amount: response.body.rows[0].amount as string };
  }
});

function decimal(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}
