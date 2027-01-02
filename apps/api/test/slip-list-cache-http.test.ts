import type { Express } from 'express';
import pino from 'pino';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { clearSlipListCache, writeSlipListCache } from '../src/lib/slip-list-cache.ts';
import { resetActiveUserCache } from '../src/middleware/authz.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { testSecurity, unusedPhotoStorage } from './app-security.ts';

const FINANCE_ID = '11111111-1111-4111-8111-111111111111';
const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');

function cachedApp(): { app: Express; slipQueries: () => number } {
  let slipQueries = 0;
  const db = {
    query: async (text: string) => {
      if (text.includes('FROM users')) {
        return {
          rows: [
            {
              id: FINANCE_ID,
              name: 'Finance Cache',
              email: 'finance.cache@example.com',
              role: 'finance',
              password_hash: 'unused',
              is_active: true,
              must_change_password: false,
              totp_enabled: true,
              failed_attempts: 0,
              locked_until: null,
            },
          ],
        };
      }
      if (text.includes('FROM fuel_slips')) {
        slipQueries += 1;
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const app = createApp({
    db,
    logger: pino({ level: 'silent' }),
    security: testSecurity,
    session: (req, _res, next) => {
      Object.assign(req, {
        session: {
          user: { id: FINANCE_ID, role: 'finance', mfaVerified: true },
          createdAt: Date.now(),
          lastSeen: Date.now(),
        },
      });
      next();
    },
    mount: (expressApp) => {
      mountRoutes(expressApp, {
        db: db as never,
        totpKey: TOTP_KEY,
        storage: unusedPhotoStorage,
        cacheReads: true,
      });
    },
  });
  return { app, slipQueries: () => slipQueries };
}

describe('finance slip list cache', () => {
  afterEach(() => {
    clearSlipListCache();
    resetActiveUserCache();
  });

  it('reads the slip page once and reuses it for the same finance URL', async () => {
    const { app, slipQueries } = cachedApp();
    const first = await request(app).get('/api/finance/slips');
    const second = await request(app).get('/api/finance/slips');
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(slipQueries()).toBe(1);
  });

  it('reads the database again after the stored pages are cleared', async () => {
    const { app, slipQueries } = cachedApp();
    expect((await request(app).get('/api/finance/slips')).status).toBe(200);
    clearSlipListCache();
    expect((await request(app).get('/api/finance/slips')).status).toBe(200);
    expect(slipQueries()).toBe(2);
  });

  it('returns the stale page while one refresh reads the database', async () => {
    const { app, slipQueries } = cachedApp();
    writeSlipListCache(
      'slips:/api/finance/slips',
      '{"slips":[],"nextCursor":null}',
      Date.now() - 1_000,
    );
    const stale = await request(app).get('/api/finance/slips');
    expect(stale.status).toBe(200);
    expect(stale.body).toEqual({ slips: [], nextCursor: null });
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(slipQueries()).toBe(1);
  });
});
