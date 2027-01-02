import type { Express } from 'express';
import pino from 'pino';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { openApiDocument, routesMissingFromDocument } from '../src/openapi.ts';
import { listRoutes } from '../src/middleware/authz.ts';
import { mountRoutes } from '../src/mount-routes.ts';
import { testSecurity, unusedPhotoStorage } from './app-security.ts';

const TOTP_KEY = Buffer.from('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', 'base64');

function testApp(nodeEnv: 'development' | 'test' | 'production'): Express {
  const db = {
    query: async () => ({ rows: [] }),
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
  } as unknown as Pool;
  return createApp({
    db,
    logger: pino({ level: 'silent' }),
    security: testSecurity,
    nodeEnv,
    // WHY: requireMfa reads req.session. The real server always installs the session store.
    // Without this stub, a production 404 walks into that middleware and throws.
    session: (req, _res, next) => {
      Object.assign(req, { session: {} });
      next();
    },
    mount: (app) => {
      mountRoutes(app, { db, totpKey: TOTP_KEY, storage: unusedPhotoStorage });
    },
  });
}

describe('OpenAPI document', () => {
  it('fails when a registered route is missing from the document', () => {
    const missing = routesMissingFromDocument([{ method: 'GET', path: '/api/ghost' }], {
      paths: {},
    });
    expect(missing).toEqual(['GET /api/ghost']);
  });

  it('includes every route the non-production app registers', () => {
    const app = testApp('test');
    const document = openApiDocument();
    expect(document.openapi).toBe('3.1.0');
    const missing = routesMissingFromDocument(listRoutes(app), document);
    expect(missing).toEqual([]);
  });

  it('serves the document outside production and hides it in production', async () => {
    const exposed = await request(testApp('development')).get('/api/openapi.json');
    expect(exposed.status).toBe(200);
    expect(exposed.body.openapi).toBe('3.1.0');
    expect(exposed.body.paths['/api/auth/login']).toBeTruthy();

    const hidden = await request(testApp('production')).get('/api/openapi.json');
    expect(hidden.status).toBe(404);
    expect(hidden.body.error.code).toBe('NOT_FOUND');
  });

  it('gzips a JSON response when the client asks for gzip', async () => {
    const compressed = await request(testApp('development'))
      .get('/api/openapi.json')
      .set('Accept-Encoding', 'gzip');
    expect(compressed.status).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('gzip');
  });
});
