import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { apiContracts } from '../src/index.ts';
import { createApp } from '../src/app.ts';
import { invalidEnvNames, parseEnv } from '../src/config/env.ts';
import { createPool, createQuery, poolCounts } from '../src/db/pool.ts';
import { poolCheckoutTimedOut } from '../src/db/pool-timeout.ts';
import { withTransaction } from '../src/db/tx.ts';
import { AppError } from '../src/lib/errors.ts';
import { redactRequestUrl } from '../src/lib/request-log.ts';
import { resolveRequestId } from '../src/lib/request-id.ts';
import {
  listRoutes,
  loadActiveAccount,
  requireRole,
  resetActiveUserCache,
  route,
} from '../src/middleware/authz.ts';
import { contentTypeAllowed, originAllowed, uploadRateKey } from '../src/middleware/hardening.ts';
import { uploadIsOverloaded, uploadOverloadGuard } from '../src/middleware/overload.ts';
import {
  isInternalAddress,
  metricsAllowed,
  observeHttp,
  queryName,
  routePattern,
  statusClass,
} from '../src/metrics.ts';
import { listUsers } from '../src/modules/admin/users.ts';
import {
  createVehicle,
  listActiveVehicles,
  listVehicles,
  updateVehicle,
} from '../src/modules/admin/vehicles.ts';
import { decodeAuditCursor, encodeAuditCursor, listAudit } from '../src/modules/audit/list.ts';
import { record, stripSecrets } from '../src/modules/audit/record.ts';
import { findUserByEmail, findUserById, recordFailedLogin } from '../src/modules/auth/account.ts';
import { auditFromRequest, requestId } from '../src/modules/auth/audit-request.ts';
import { lockDurationMs, retryAfterSeconds } from '../src/modules/auth/lockout.ts';
import { checkPasswordPolicy } from '../src/modules/auth/password.ts';
import { enforceSessionLifetime } from '../src/modules/auth/session.ts';
import { decryptTotpSecret, encryptTotpSecret } from '../src/modules/auth/totp-secret.ts';
import {
  countAwaitingReview,
  processOutboxOnce,
  readOutboxMetrics,
} from '../src/modules/mail/deliver.ts';
import { backoffMinutes } from '../src/modules/mail/backoff.ts';
import { slipNoticeText } from '../src/modules/mail/message.ts';
import { createResendProvider, createSmtpProvider } from '../src/modules/mail/provider.ts';
import {
  decodeFinanceCursor,
  encodeFinanceCursor,
  readFilteredTotal,
  searchSlips,
  slipWhere,
} from '../src/modules/slips/finance.ts';
import { neutraliseSpreadsheetText } from '../src/modules/slips/export-slips.ts';
import { parseSlipAmount, parseSlipLitres, readSlipForm } from '../src/modules/slips/fields.ts';
import { decodeSlipCursor } from '../src/modules/slips/http.ts';
import { findSlipForRead, listOwnSlips } from '../src/modules/slips/queries.ts';
import {
  photoQueueIsBusy,
  photoQueueWaitingMax,
  PhotoBusyError,
} from '../src/modules/storage/image.ts';
import { photoObjectKey } from '../src/modules/storage/key.ts';
import { usesPathStyle } from '../src/modules/storage/s3.ts';
import {
  countSlipsPastRetention,
  deleteOrphanPhotos,
  msUntilRetentionSweep,
} from '../src/modules/storage/sweep.ts';
import { inclusiveDayCount, isIsoDate, rangeLabel } from '../src/modules/totals/range.ts';
import { attachRequestId } from '../src/sentry.ts';
import { cacheControlFor, fileInsideRoot, preferredEncoding } from '../src/web-static.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';

vi.mock('@fsms/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fsms/shared')>();
  return {
    ...actual,
    parseMoney: (input: string) => {
      if (input === 'boom') {
        throw new Error('parser broke');
      }
      return actual.parseMoney(input);
    },
  };
});

const logger = pino({ level: 'silent' });
const trail = {
  ip: null,
  userAgent: null,
  requestId: 'branch-test',
};

afterEach(() => {
  resetActiveUserCache();
  vi.restoreAllMocks();
});

/**
 * WHY: a pool that answers from a script lets a guard run without Postgres. The real
 * database never returns a broken row, so this is the only way those branches execute.
 */
function scriptedPool(
  answer: (sql: string, params?: readonly unknown[]) => { rows: unknown[]; rowCount?: number },
): Pool {
  const client = {
    query: async (sql: string, params?: readonly unknown[]) => answer(sql, params),
    release: () => undefined,
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => answer(sql, params),
    connect: async () => client,
  } as unknown as Pool;
}

describe('remaining branch guards', () => {
  it('re-exports the shared contracts from the package entry', () => {
    expect(apiContracts.formatMoney(100n)).toBe('R 1.00');
  });

  it('names an environment issue that has no variable', () => {
    const error = new z.ZodError([{ code: 'custom', path: [], message: 'bad', input: undefined }]);
    expect(invalidEnvNames(error)).toEqual(['environment']);
    const production = parseEnv({
      NODE_ENV: 'production',
      PORT: '3000',
      DATABASE_URL: 'postgresql://fsms:secret@localhost:5432/fsms',
      SESSION_SECRET: 'dev-only-session-secret-change-me-32chars',
      TOTP_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
      APP_ORIGIN: 'https://slips.example',
      S3_ENDPOINT: 'https://s3.af-south-1.amazonaws.com',
      S3_REGION: 'af-south-1',
      S3_BUCKET: 'fuel-slips',
      S3_ACCESS_KEY: 'fsms',
      S3_SECRET_KEY: 'fsms_dev_secret',
      EMAIL_PROVIDER: 'smtp',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
      SMTP_FROM: 'Fuel Slips <slips@localhost>',
      TZ: 'Africa/Johannesburg',
    });
    expect(production.session.cookieName).toBe('__Host-fsid');
    expect(production.session.secureCookie).toBe(true);
  });

  it('keeps a request id, a redacted search, and a pool timeout apart', () => {
    expect(resolveRequestId({ 'x-request-id': '' })).not.toBe('');
    expect(redactRequestUrl('/api/admin/users?q=driver@example.com&limit=10')).toContain(
      'q=[redacted]',
    );
    expect(poolCheckoutTimedOut(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(poolCheckoutTimedOut('nope')).toBe(false);
    expect(poolCounts({ totalCount: 2, idleCount: 1, waitingCount: 0 })).toEqual({
      total: 2,
      idle: 1,
      waiting: 0,
    });
  });

  it('times a query and warns when it is slow', async () => {
    const lines: string[] = [];
    let tick = 0;
    const query = createQuery({
      run: async () => ({ rows: [{ n: 1 }] }),
      logger: {
        debug: () => {
          lines.push('debug');
        },
        warn: () => {
          lines.push('warn');
        },
      },
      now: () => {
        tick += 250;
        return tick;
      },
    });
    await expect(query('SELECT 1')).resolves.toEqual([{ n: 1 }]);
    expect(lines).toEqual(['warn']);
  });

  it('returns a pool result that is not a promise', async () => {
    const original = Pool.prototype.query;
    Pool.prototype.query = (() => 'plain') as unknown as typeof Pool.prototype.query;
    const pool = createPool('postgresql://fsms:secret@127.0.0.1:1/fsms', 1);
    try {
      expect(pool.query('SELECT 1')).toBe('plain');
      const timed = pool.query({ text: 'SELECT 1' } as never);
      expect(timed).toBe('plain');
    } finally {
      Pool.prototype.query = original;
      await pool.end();
    }
  });

  it('destroys the client when rollback itself fails', async () => {
    const released: unknown[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql === 'ROLLBACK') {
            throw new Error('rollback failed');
          }
          return { rows: [] };
        },
        release: (error?: unknown) => {
          released.push(error);
        },
      }),
    };
    await expect(
      withTransaction(pool as unknown as Pool, async () => {
        throw new Error('write failed');
      }),
    ).rejects.toThrow('write failed');
    expect(released[0]).toBeInstanceOf(Error);
  });

  it('refuses a route with no role and a protected route with no database', () => {
    const router = express.Router();
    expect(() => route(router, 'get', '/none', { roles: [] }, (() => undefined) as never)).toThrow(
      'at least one role',
    );
    expect(() =>
      route(router, 'get', '/secure', 'authenticated', (() => undefined) as never),
    ).toThrow('needs a database');
    route(router, 'get', '/open', 'public', (_req, res) => {
      res.status(204).end();
    });
    const bare = express();
    expect(listRoutes(bare)).toEqual([]);
    const role = requireRole('admin');
    const denied: { status?: number } = {};
    role(
      { session: {} } as never,
      {
        locals: {},
        status(code: number) {
          denied.status = code;
          return this;
        },
        json() {
          return this;
        },
      } as never,
      () => undefined,
    );
    expect(denied.status).toBe(403);
  });

  it('drops a cached account that is missing or inactive', async () => {
    await expect(loadActiveAccount('missing', 1, async () => null)).resolves.toBeNull();
    await expect(
      loadActiveAccount('gone', 2, async () => ({ id: 'gone', role: 'driver', isActive: false })),
    ).resolves.toEqual({ id: 'gone', role: 'driver', isActive: false });
  });

  it('checks origin, content type, and the upload key', () => {
    expect(originAllowed(TEST_APP_ORIGIN, '', `${TEST_APP_ORIGIN}/login`)).toBe(true);
    expect(contentTypeAllowed('GET', '/api/auth/login', undefined)).toBe(true);
    expect(contentTypeAllowed('POST', '/api/auth/login', 'text/plain')).toBe(false);
    expect(contentTypeAllowed('POST', '/api/slips', 'multipart/form-data')).toBe(true);
    expect(uploadRateKey(undefined, '203.0.113.9')).toBe('anonymous:203.0.113.9');
    expect(uploadRateKey('driver-1', '203.0.113.9')).toBe('user:driver-1');
    expect(uploadIsOverloaded(200)).toBe(false);
    expect(uploadIsOverloaded(201)).toBe(true);
  });

  it('labels status classes, private addresses, and metric scrapes', () => {
    expect(statusClass(101)).toBe('1xx');
    expect(statusClass(404)).toBe('4xx');
    expect(statusClass(503)).toBe('5xx');
    expect(isInternalAddress('192.168.0.8')).toBe(true);
    expect(isInternalAddress('172.15.0.1')).toBe(false);
    expect(isInternalAddress('172.32.0.1')).toBe(false);
    expect(isInternalAddress('2001:db8::1')).toBe(false);
    expect(isInternalAddress('::ffff:10.0.0.2')).toBe(true);
    expect(
      metricsAllowed({
        socketAddress: '10.0.0.2',
        clientAddress: '8.8.8.8',
        authorization: undefined,
        token: undefined,
      }),
    ).toBe(false);
    expect(
      metricsAllowed({
        socketAddress: '127.0.0.1',
        clientAddress: undefined,
        authorization: undefined,
        token: undefined,
      }),
    ).toBe(true);
    observeHttp({ method: 'TRACE', route: '/x', status: 200, seconds: 0.01 });
    expect(routePattern({ baseUrl: '/api/slips', route: { path: '/:id' } })).toBe('/api/slips/:id');
    expect(routePattern({})).toBe('unmatched');
    expect(routePattern({ route: { path: '/' } })).toBe('/');
    expect(queryName('SELECT 1')).toEqual(expect.any(String));
  });

  it('reads a user row with a text lock time and refuses a broken row', async () => {
    const found = await findUserByEmail(
      scriptedPool(() => ({
        rows: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Pat',
            email: 'pat@example.com',
            role: 'driver',
            password_hash: 'hash',
            is_active: true,
            must_change_password: false,
            totp_enabled: false,
            failed_attempts: '2',
            locked_until: '2026-12-01T00:00:00.000Z',
          },
        ],
      })),
      'pat@example.com',
    );
    expect(found?.failedAttempts).toBe(2);
    expect(found?.lockedUntil).toBeInstanceOf(Date);
    await expect(
      findUserById(
        scriptedPool(() => ({ rows: [{ id: 1 }] })),
        '11111111-1111-4111-8111-111111111111',
      ),
    ).rejects.toThrow('user row is incomplete');
    await expect(
      findUserByEmail(
        scriptedPool(() => ({ rows: [] })),
        'nobody@example.com',
      ),
    ).resolves.toBeNull();
  });

  it('fails a login count that updates no user', async () => {
    const user = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Pat',
      email: 'pat@example.com',
      role: 'driver' as const,
      passwordHash: 'hash',
      isActive: true,
      mustChangePassword: false,
      totpEnabled: false,
      failedAttempts: 0,
      lockedUntil: null,
    };
    await expect(
      recordFailedLogin(
        scriptedPool((sql) => {
          if (sql.includes('UPDATE users')) {
            return { rows: [] };
          }
          return { rows: [] };
        }),
        user,
        new Date('2026-12-01T00:00:00.000Z'),
        { ip: '203.0.113.9', userAgent: 'test', requestId: 'login' },
      ),
    ).rejects.toThrow('Failed login did not update a user.');
    expect(lockDurationMs(4)).toBeNull();
    expect(lockDurationMs(15)).toBe(15 * 60 * 1000);
    expect(retryAfterSeconds(new Date(0), new Date(1000))).toBe(0);
  });

  it('reads the request id and the browser from the response', () => {
    expect(requestId({ locals: {} } as never)).toBe('unknown');
    const trailFromRequest = auditFromRequest(
      { ip: '203.0.113.9', get: () => undefined } as never,
      { locals: { requestId: 'req-9' } } as never,
    );
    expect(trailFromRequest.userAgent).toBeNull();
    expect(trailFromRequest.requestId).toBe('req-9');
  });

  it('expires a staff session and leaves a request with no session alone', () => {
    const settings = {
      driverIdleMs: 1000,
      driverAbsoluteMs: 5000,
      staffIdleMs: 1000,
      staffAbsoluteMs: 5000,
    };
    const lifetime = enforceSessionLifetime(settings, () => 10_000);
    let nextCalled = false;
    lifetime({ session: {} } as never, { locals: {} } as never, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    const expired: { status?: number; body?: unknown } = {};
    lifetime(
      {
        session: {
          user: { id: 'a', role: 'admin', mfaVerified: true },
          createdAt: 1,
          lastSeen: 1,
          destroy(callback: () => void) {
            callback();
          },
        },
      } as never,
      {
        locals: {},
        status(code: number) {
          expired.status = code;
          return this;
        },
        json(body: unknown) {
          expired.body = body;
          return this;
        },
      } as never,
      () => undefined,
    );
    expect(expired.status).toBe(401);
  });

  it('round-trips a totp secret and rejects a short identity check', () => {
    const key = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');
    const stored = encryptTotpSecret('SECRET', key);
    expect(decryptTotpSecret(stored, key)).toBe('SECRET');
    expect(checkPasswordPolicy('short', { email: 'a@b.c', name: 'Al' })).toBe('TOO_SHORT');
    expect(
      checkPasswordPolicy('xxdriverxx99', { email: 'driver@example.com', name: 'Al Bo' }),
    ).toBe('CONTAINS_IDENTITY');
    expect(checkPasswordPolicy('correct horse', { email: 'a@b.c', name: 'Al' })).toBeNull();
  });

  it('strips secrets and stores a request id from the header', async () => {
    expect(stripSecrets([{ password: 'x', keep: 1 }])).toEqual([{ keep: 1 }]);
    expect(stripSecrets('plain')).toBe('plain');
    const inserted: unknown[][] = [];
    const db = {
      query: async (_sql: string, params: unknown[]) => {
        inserted.push(params);
        return { rows: [] };
      },
    };
    await record(db as never, {
      actor: { id: '11111111-1111-4111-8111-111111111111', role: 'admin' },
      action: 'user_updated',
      entityType: 'user',
      entityId: null,
      before: null,
      req: { headers: { 'x-request-id': ['header-id'] }, get: () => '' },
    });
    await record(db as never, {
      actor: { id: '11111111-1111-4111-8111-111111111111', role: 'admin' },
      action: 'user_updated',
      entityType: 'user',
      entityId: null,
      after: { name: 'Pat' },
      reason: 'fix',
      req: { id: '', headers: { 'x-request-id': 'bad id' } },
    });
    expect(inserted[0]?.[10]).toBe('header-id');
    expect(inserted[1]?.[10]).toBe('unknown');
  });

  it('decodes audit cursors and lists with every filter', async () => {
    const token = encodeAuditCursor('2026-12-01 00:00:00+00', '12');
    expect(decodeAuditCursor(token)).toEqual({ at: '2026-12-01 00:00:00+00', id: '12' });
    expect(decodeAuditCursor('%%%')).toBeNull();
    expect(
      decodeAuditCursor(Buffer.from(JSON.stringify({ at: 1, id: 'x' })).toString('base64url')),
    ).toBeNull();
    const page = await listAudit(
      scriptedPool(() => ({ rows: [] })),
      {
        actor: '11111111-1111-4111-8111-111111111111',
        action: 'user_updated',
        entity: 'user',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-02T00:00:00.000Z',
      },
      { at: '2026-12-01 00:00:00+00', id: '12' },
    );
    expect(page.events).toEqual([]);
    const byId = await listAudit(
      scriptedPool(() => ({ rows: [] })),
      { entity: '11111111-1111-4111-8111-111111111111' },
      null,
    );
    expect(byId.nextCursor).toBeNull();
  });

  it('rejects a broken vehicle row and a database error that is not a duplicate', async () => {
    await expect(
      listVehicles(
        scriptedPool(() => ({ rows: [{ id: 1 }] })),
        { limit: 10, cursorId: null },
      ),
    ).rejects.toThrow('vehicle row is incomplete');
    const listed = await listVehicles(
      scriptedPool(() => ({
        rows: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            registration: 'CA1',
            description: null,
            is_active: true,
            created_at: new Date('2026-12-01T00:00:00.000Z'),
          },
        ],
      })),
      { limit: 10, cursorId: null },
    );
    expect(listed.vehicles[0]?.description).toBeNull();
    const active = await listActiveVehicles(
      scriptedPool(() => ({
        rows: [
          { id: '1', registration: 'CA1' },
          { id: '2', registration: 'CA2' },
        ],
      })),
      { limit: 1, afterRegistration: null },
    );
    expect(active.nextCursor).toBe('CA1');
    await expect(
      createVehicle(
        scriptedPool(() => ({ rows: [] })),
        { id: '11111111-1111-4111-8111-111111111111', role: 'admin' },
        { registration: 'A'.repeat(33), description: null },
        trail,
      ),
    ).resolves.toMatchObject({ code: 'REGISTRATION_INVALID' });
    await expect(
      createVehicle(
        scriptedPool((sql) => {
          if (sql === 'BEGIN' || sql.startsWith('BEGIN') || sql === 'ROLLBACK') {
            return { rows: [] };
          }
          throw new Error('disk failed');
        }),
        { id: '11111111-1111-4111-8111-111111111111', role: 'admin' },
        { registration: 'CA55', description: 'Yard' },
        trail,
      ),
    ).rejects.toThrow('disk failed');
    await expect(
      updateVehicle(
        scriptedPool((sql) => {
          if (sql.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: '11111111-1111-4111-8111-111111111111',
                  registration: 'CA55',
                  description: 'Yard',
                  is_active: true,
                  created_at: new Date('2026-12-01T00:00:00.000Z'),
                },
              ],
            };
          }
          if (sql.startsWith('UPDATE')) {
            throw Object.assign(new Error('duplicate'), { code: '23505' });
          }
          return { rows: [] };
        }),
        { id: '22222222-2222-4222-8222-222222222222', role: 'admin' },
        '11111111-1111-4111-8111-111111111111',
        { registration: 'CA56' },
        trail,
      ),
    ).resolves.toMatchObject({ code: 'REGISTRATION_TAKEN' });
  });

  it('refuses a broken admin user row', async () => {
    await expect(
      listUsers(
        scriptedPool(() => ({ rows: [{ id: 'x', role: 'boss' }] })),
        { limit: 10, cursorId: null, search: null },
      ),
    ).rejects.toThrow('user row is incomplete');
  });

  it('builds slip filters, cursors, and a missing total', async () => {
    const params: unknown[] = [];
    expect(
      slipWhere(
        {
          from: '2026-12-01',
          to: '2026-12-02',
          driverId: '11111111-1111-4111-8111-111111111111',
          vehicleId: '22222222-2222-4222-8222-222222222222',
          fuelType: 'diesel',
          status: 'verified',
          amountExact: '10.00',
          slipNumber: 'A1',
          includeVoided: true,
        },
        params,
      ),
    ).toContain('slip_number');
    expect(slipWhere({ includeVoided: false, amountMin: '1.00', amountMax: '2.00' }, [])).toContain(
      'voided_at',
    );
    const cursor = encodeFinanceCursor('2026-12-01T00:00:00.000Z', randomUUID());
    expect(decodeFinanceCursor(cursor).id).toMatch(/-/);
    expect(() => decodeFinanceCursor('%%%')).toThrow('cursor');
    expect(() => decodeFinanceCursor(Buffer.from('null').toString('base64url'))).toThrow('cursor');
    expect(() =>
      decodeFinanceCursor(Buffer.from(JSON.stringify({ at: '', id: 1 })).toString('base64url')),
    ).toThrow('cursor');
    await expect(
      readFilteredTotal(
        scriptedPool(() => ({ rows: [] })),
        { includeVoided: false },
      ),
    ).rejects.toThrow('Filtered total returned no row.');
    await expect(
      searchSlips(
        scriptedPool(() => ({
          rows: [
            {
              id: randomUUID(),
              amount: '1.00',
              fuel_type: 'gas',
              status: 'submitted',
              business_date: '2026-12-01',
              uploaded_at: new Date(),
              slip_at: new Date(),
              driver_id: randomUUID(),
              driver_name: 'Pat',
              vehicle_id: null,
              vehicle_registration: null,
              litres: null,
              slip_number: null,
              notes: null,
              voided_at: null,
              reviewed_by: null,
              reviewed_at: null,
              version: 1,
            },
          ],
        })),
        { includeVoided: false },
        null,
      ),
    ).rejects.toThrow('Unexpected fuel type.');
    expect(neutraliseSpreadsheetText('')).toBe('');
    expect(neutraliseSpreadsheetText('plain')).toBe('plain');
    expect(neutraliseSpreadsheetText('+1')).toBe("'+1");
  });

  it('decodes a slip cursor and maps a stored timestamp string', async () => {
    expect(() => decodeSlipCursor('%%%')).toThrow('cursor');
    expect(() => decodeSlipCursor(Buffer.from('[]').toString('base64url'))).toThrow('cursor');
    expect(() =>
      decodeSlipCursor(Buffer.from(JSON.stringify({ at: '', id: 'nope' })).toString('base64url')),
    ).toThrow('cursor');
    const listed = await listOwnSlips(
      scriptedPool(() => ({
        rows: [
          {
            id: randomUUID(),
            amount: '1.00',
            fuel_type: 'petrol',
            status: 'queried',
            uploaded_at: '2026-12-01T00:00:00.000Z',
            uploaded_at_text: '2026-12-01T00:00:00.000Z',
            business_date: '2026-12-01',
            vehicle_registration: null,
          },
        ],
      })),
      randomUUID(),
      null,
    );
    expect(listed.slips).toHaveLength(1);
    await expect(
      findSlipForRead(
        scriptedPool(() => ({
          rows: [
            {
              id: randomUUID(),
              driver_id: randomUUID(),
              amount: '1.00',
              fuel_type: 'petrol',
              status: 'lost',
              uploaded_at: new Date(),
              business_date: '2026-12-01',
              vehicle_registration: null,
              notes: null,
            },
          ],
        })),
        randomUUID(),
      ),
    ).rejects.toThrow('Unexpected slip status.');
    await expect(
      findSlipForRead(
        scriptedPool(() => ({ rows: [] })),
        randomUUID(),
      ),
    ).resolves.toBeUndefined();
  });

  it('rethrows a money parser failure and names a blank form', () => {
    expect(() => parseSlipAmount('boom')).toThrow('parser broke');
    expect(() => parseSlipLitres('boom')).toThrow('parser broke');
    expect(() => readSlipForm(null)).toThrow('Enter an amount');
    expect(() =>
      readSlipForm({
        amount: '10.00',
        fuelType: 'petrol',
        idempotencyKey: randomUUID(),
        litres: '1.00',
      }),
    ).not.toThrow();
  });

  it('covers mail waits, a slip with no vehicle, and outbox failures', async () => {
    expect(backoffMinutes(0)).toBe(1);
    expect(backoffMinutes(9)).toBe(120);
    const notice = slipNoticeText({
      slipId: randomUUID(),
      driverName: 'Pat',
      vehicle: null,
      amount: '10.00',
      fuelType: 'petrol',
      slipAt: new Date('2026-12-01T00:00:00.000Z'),
      appOrigin: 'http://localhost:5173/',
    });
    expect(notice.text).toContain('Vehicle: none');
    expect(notice.text).toContain('http://localhost:5173/finance/slips/');
    const smtp = createSmtpProvider({
      provider: 'smtp',
      smtpHost: 'localhost',
      smtpPort: 1025,
      smtpUser: 'mailer',
      smtpPassword: undefined,
      from: 'Fuel Slips <slips@localhost>',
    });
    expect(typeof smtp.send).toBe('function');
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
      refused.send({ to: 'finance.one@example.com', subject: 'Slip', text: 'Amount' }),
    ).rejects.toThrow('Resend rejected');

    const claims = [
      { id: '1', kind: 'other', payload: {}, attempts: 0 },
      { id: '2', kind: 'slip_uploaded', payload: null, attempts: 0 },
      { id: '3', kind: 'slip_uploaded', payload: { slipId: '' }, attempts: 0 },
      { id: '4', kind: 'slip_uploaded', payload: { slipId: randomUUID() }, attempts: 0 },
    ];
    let claimIndex = 0;
    const failures: number[] = [];
    const pool = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE SKIP LOCKED')) {
        const row = claims[claimIndex];
        claimIndex += 1;
        return { rows: row ? [row] : [] };
      }
      if (sql.includes('FROM fuel_slips')) {
        return { rows: [] };
      }
      if (sql.includes('SET attempts')) {
        const attempts = claimIndex >= 4 ? 6 : 1;
        failures.push(attempts);
        return { rows: [{ attempts }] };
      }
      if (sql.includes('count(*)')) {
        return { rows: [] };
      }
      if (sql.includes('awaiting')) {
        return { rows: [] };
      }
      return { rows: [], rowCount: 1 };
    });
    const captured: unknown[] = [];
    for (let index = 0; index < claims.length; index += 1) {
      await processOutboxOnce(pool, {
        appOrigin: 'http://localhost:5173',
        provider: { send: async () => undefined },
        captureException: (error) => {
          captured.push(error);
        },
      });
    }
    expect(failures.length).toBe(4);
    expect(captured.length).toBe(1);
    await expect(readOutboxMetrics(pool)).resolves.toEqual({
      pending: 0,
      oldestPendingAgeSeconds: null,
    });
    await expect(countAwaitingReview(pool)).resolves.toBe(0);
  });

  it('covers photo queue limits, object keys, and an empty sweep', async () => {
    expect(photoQueueWaitingMax(undefined)).toBe(20);
    expect(photoQueueWaitingMax('')).toBe(20);
    expect(photoQueueWaitingMax('nope')).toBe(20);
    expect(photoQueueWaitingMax('0')).toBe(20);
    expect(photoQueueWaitingMax('8')).toBe(8);
    expect(photoQueueIsBusy(21)).toBe(true);
    expect(photoQueueIsBusy(20)).toBe(false);
    expect(photoObjectKey(new Date('2026-01-01T00:30:00.000Z'), 'abc')).toBe(
      'slips/2026/01/abc.jpg',
    );
    expect(usesPathStyle('https://s3.amazonaws.com')).toBe(false);
    expect(usesPathStyle('https://bucket.s3.amazonaws.com')).toBe(false);
    expect(usesPathStyle('http://localhost:9000')).toBe(true);
    const deleted = await deleteOrphanPhotos(
      scriptedPool(() => ({ rows: [] })),
      {
        putPhoto: async () => undefined,
        getSignedPhotoUrl: async () => 'https://example',
        deletePhoto: async () => undefined,
        listPhotos: async () => [],
      },
    );
    expect(deleted).toBe(0);
    await expect(
      countSlipsPastRetention(
        scriptedPool(() => ({ rows: [] })),
        5,
      ),
    ).resolves.toBe(0);
    const noon = Date.UTC(2026, 11, 18, 12, 0, 0);
    expect(msUntilRetentionSweep(noon)).toBe(12 * 60 * 60 * 1000);
    expect(msUntilRetentionSweep(Date.UTC(2026, 11, 18, 0, 0, 0))).toBe(0);
  });

  it('checks calendar dates and range labels', () => {
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('01-12-2026')).toBe(false);
    expect(isIsoDate('2026-12-01')).toBe(true);
    expect(inclusiveDayCount('2026-12-01', '2026-12-01')).toBe(1);
    expect(rangeLabel('2026-12-01', '2026-12-01')).not.toContain(' to ');
    expect(rangeLabel('2026-12-01', '2026-12-07')).toContain(' to ');
  });

  it('copies a request id onto a Sentry event and drops the body', () => {
    const tagged = attachRequestId({
      request: { headers: { 'X-Request-Id': 'from-header' }, data: { a: 1 }, cookies: { a: 1 } },
    });
    expect((tagged as { tags?: { request_id?: string } }).tags?.request_id).toBe('from-header');
    expect(tagged.request?.data).toBeUndefined();
    const fromTag = attachRequestId({ tags: { request_id: 'from-tag' } });
    expect(fromTag.tags?.request_id).toBe('from-tag');
    const empty = attachRequestId({
      request: { headers: { 'x-request-id': '' } },
    });
    expect((empty as { tags?: unknown }).tags).toBeUndefined();
  });

  it('refuses a bad web path and prefers no encoding when the header is empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'fsms-branch-'));
    writeFileSync(join(root, 'index.html'), '<html></html>');
    expect(preferredEncoding('')).toBeNull();
    expect(preferredEncoding('br;q=nope, gzip;q=0.2')).toBe('gzip');
    expect(preferredEncoding('identity')).toBeNull();
    expect(cacheControlFor('/srv/icon.png')).toBeUndefined();
    expect(fileInsideRoot(root, '/%E0%A4%A')).toBeUndefined();
    expect(fileInsideRoot(root, '/ok\0name')).toBeUndefined();
    expect(fileInsideRoot(root, '/index.html')?.endsWith('index.html')).toBe(true);
  });
});

describe('app error branches', () => {
  it('returns 400 for broken JSON, 413 for a huge body, and Retry-After for a busy photo', async () => {
    const busy = new PhotoBusyError();
    const odd = new AppError('BUSY', 503, 'Wait.') as AppError & { retryAfterSeconds?: unknown };
    odd.retryAfterSeconds = 'soon';
    const app = createApp({
      db: { query: async () => ({}) },
      logger,
      security: testSecurity,
      mount: (mounted) => {
        mounted.get('/busy', () => {
          throw busy;
        });
        mounted.get('/odd', () => {
          throw odd;
        });
        mounted.post('/echo', (_req, res) => {
          res.status(204).end();
        });
      },
    });
    const broken = await request(app)
      .post('/echo')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{');
    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe('INVALID_JSON');
    const huge = await request(app)
      .post('/echo')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({ note: 'x'.repeat(120_000) });
    expect(huge.status).toBe(413);
    const photo = await request(app).get('/busy');
    expect(photo.status).toBe(503);
    expect(photo.headers['retry-after']).toBe('5');
    const plain = await request(app).get('/odd');
    expect(plain.status).toBe(503);
    expect(plain.headers['retry-after']).toBeUndefined();
  });

  it('passes a request that is not an upload and labels a missing request id', async () => {
    const guard = uploadOverloadGuard(() => 500);
    let passed = false;
    guard({ method: 'GET', path: '/api/slips' } as never, { locals: {} } as never, () => {
      passed = true;
    });
    expect(passed).toBe(true);
    const body: { value?: unknown } = {};
    guard(
      { method: 'POST', path: '/api/slips' } as never,
      {
        locals: {},
        setHeader() {
          return undefined;
        },
        status() {
          return this;
        },
        json(value: unknown) {
          body.value = value;
          return this;
        },
      } as never,
      () => undefined,
    );
    expect(JSON.stringify(body.value)).toContain('unknown');
  });

  it('serves the shell for a client route and skips a compressed name', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fsms-web-branch-'));
    writeFileSync(join(root, 'index.html'), '<html>shell</html>');
    const app = createApp({
      db: { query: async () => ({}) },
      logger,
      security: testSecurity,
      webRoot: root,
    });
    const page = await request(app).get('/finance');
    expect(page.status).toBe(200);
    expect(page.text).toContain('shell');
    const compressed = await request(app).get('/assets/app.js.br');
    expect(compressed.status).toBe(404);
    const posted = await request(app)
      .post('/finance')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({});
    expect(posted.status).toBe(404);
    const missingRoot = createApp({
      db: { query: async () => ({}) },
      logger,
      security: testSecurity,
      webRoot: mkdtempSync(join(tmpdir(), 'fsms-web-empty-')),
    });
    const missing = await request(missingRoot).get('/login');
    expect(missing.status).toBe(404);
  });
});
