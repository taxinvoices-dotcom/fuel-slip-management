import { assert, describe, it } from './node-compat.ts';
import type { Express, RequestHandler } from 'express';
import session from 'express-session';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.ts';
import {
  API_REQUESTS_PER_MINUTE,
  AUTH_REQUESTS_PER_MINUTE,
  HSTS_MAX_AGE_SECONDS,
  PERMISSIONS_POLICY,
  UPLOAD_REQUESTS_PER_WINDOW,
  configuredOrigin,
  contentTypeAllowed,
  originAllowed,
  uploadRateKey,
} from '../src/middleware/hardening.ts';
import { TEST_APP_ORIGIN, TEST_PHOTO_ORIGIN, testSecurity } from './app-security.ts';

const logger = pino({ level: 'silent' });

function hardenedApp(sessionHandler?: RequestHandler): Express {
  return createApp({
    db: { query: async () => ({}) },
    logger,
    security: testSecurity,
    session: sessionHandler,
    mount: (app) => {
      app.post('/test/as/:id', (req, res) => {
        const id = req.params.id;
        if (id === undefined) {
          res.status(400).end();
          return;
        }
        req.session.user = { id, role: 'driver', mfaVerified: true };
        res.status(204).end();
      });
    },
  });
}

function assertSecurityHeaders(headers: request.Response['headers']): void {
  const csp = String(headers['content-security-policy']);
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'self'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(
    csp,
    new RegExp(`img-src 'self' blob: data: ${TEST_PHOTO_ORIGIN.replaceAll('.', '\\.')}`),
  );
  assert.match(
    String(headers['strict-transport-security']),
    new RegExp(`max-age=${HSTS_MAX_AGE_SECONDS}`),
  );
  assert.match(String(headers['strict-transport-security']), /includeSubDomains/);
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['permissions-policy'], PERMISSIONS_POLICY);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['access-control-allow-origin'], undefined);
}

describe('origin and content type', () => {
  it('compares Origin exactly and Referer by its origin', () => {
    assert.equal(originAllowed(TEST_APP_ORIGIN, TEST_APP_ORIGIN, undefined), true);
    assert.equal(originAllowed(TEST_APP_ORIGIN, 'https://evil.example', TEST_APP_ORIGIN), false);
    assert.equal(originAllowed(TEST_APP_ORIGIN, undefined, `${TEST_APP_ORIGIN}/finance`), true);
    assert.equal(originAllowed(TEST_APP_ORIGIN, undefined, 'https://evil.example/finance'), false);
    assert.equal(originAllowed(TEST_APP_ORIGIN, undefined, undefined), false);
    assert.equal(originAllowed(TEST_APP_ORIGIN, undefined, 'not a url'), false);
  });

  it('allows JSON everywhere and multipart only on the slip upload', () => {
    assert.equal(
      contentTypeAllowed('POST', '/api/auth/login', 'application/json; charset=utf-8'),
      true,
    );
    assert.equal(contentTypeAllowed('POST', '/api/auth/login', 'text/plain'), false);
    assert.equal(contentTypeAllowed('POST', '/api/slips', 'multipart/form-data; boundary=x'), true);
    assert.equal(contentTypeAllowed('POST', '/api/admin/users', 'multipart/form-data'), false);
    assert.equal(contentTypeAllowed('GET', '/healthz', undefined), true);
    assert.equal(contentTypeAllowed('DELETE', '/api/admin/users/1', undefined), true);
  });

  it('keys an upload by user, and by address when nobody is signed in', () => {
    assert.equal(uploadRateKey('user-1', '203.0.113.10'), 'user:user-1');
    assert.equal(uploadRateKey(undefined, '203.0.113.10'), 'anonymous:203.0.113.10');
    assert.equal(configuredOrigin('http://127.0.0.1:9000/bucket'), 'http://127.0.0.1:9000');
  });

  it('refuses a cross-origin write and accepts our origin and a same-site Referer', async () => {
    const app = hardenedApp();
    const cross = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Content-Type', 'application/json')
      .send({ email: 'a@example.com', password: 'secret' });
    assert.equal(cross.status, 403);
    assert.equal(cross.body.error.code, 'ORIGIN_REJECTED');
    assertSecurityHeaders(cross.headers);

    const same = await request(app)
      .post('/api/missing')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({});
    assert.equal(same.status, 404);

    const referer = await request(app)
      .post('/api/missing')
      .set('Referer', `${TEST_APP_ORIGIN}/finance`)
      .set('Content-Type', 'application/json')
      .send({});
    assert.equal(referer.status, 404);
  });

  it('refuses a write that is not JSON, and allows multipart only for the slip upload', async () => {
    const app = hardenedApp();
    const text = await request(app)
      .post('/api/auth/login')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'text/plain')
      .send('hello');
    assert.equal(text.status, 415);
    assert.equal(text.body.error.code, 'UNSUPPORTED_MEDIA');

    const form = await request(app)
      .post('/api/admin/users')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'multipart/form-data; boundary=x');
    assert.equal(form.status, 415);

    const upload = await request(app)
      .post('/api/slips')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'multipart/form-data; boundary=x');
    assert.equal(upload.status, 404);
  });

  it('puts the security headers on a normal response and sends no CORS header', async () => {
    const response = await request(hardenedApp()).get('/healthz');
    assert.equal(response.status, 200);
    assertSecurityHeaders(response.headers);
  });
});

describe('rate limits', () => {
  it('returns 429 with Retry-After after 300 requests from one address', async () => {
    const app = hardenedApp();
    for (let count = 0; count < API_REQUESTS_PER_MINUTE; count += 1) {
      const response = await request(app).get('/api/limited');
      assert.equal(response.status, 404);
    }
    const blocked = await request(app).get('/api/limited');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
    assertSecurityHeaders(blocked.headers);
  });

  it('returns 429 sooner on /api/auth than on the rest of /api', async () => {
    const app = hardenedApp();
    for (let count = 0; count < AUTH_REQUESTS_PER_MINUTE; count += 1) {
      const response = await request(app)
        .post('/api/auth/probe')
        .set('Origin', TEST_APP_ORIGIN)
        .set('Content-Type', 'application/json')
        .send({});
      assert.equal(response.status, 404);
    }
    const blocked = await request(app)
      .post('/api/auth/probe')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({});
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);
  });

  it('limits slip uploads per user', async () => {
    const app = hardenedApp(
      session({
        secret: 'test-only-session-secret-change-me-32ch',
        resave: false,
        saveUninitialized: false,
      }),
    );
    const first = request.agent(app);
    const second = request.agent(app);
    const joined = await first
      .post('/test/as/user-a')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'application/json')
      .send({});
    assert.equal(joined.status, 204);
    assert.equal(
      (
        await second
          .post('/test/as/user-b')
          .set('Origin', TEST_APP_ORIGIN)
          .set('Content-Type', 'application/json')
          .send({})
      ).status,
      204,
    );

    for (let count = 0; count < UPLOAD_REQUESTS_PER_WINDOW; count += 1) {
      const response = await first
        .post('/api/slips')
        .set('Origin', TEST_APP_ORIGIN)
        .set('Content-Type', 'multipart/form-data; boundary=x');
      assert.equal(response.status, 404);
    }
    const blocked = await first
      .post('/api/slips')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'multipart/form-data; boundary=x');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers['retry-after']) > 0);

    const other = await second
      .post('/api/slips')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'multipart/form-data; boundary=x');
    assert.equal(other.status, 404);
  });

  it('honours a raised upload ceiling from the load overlay', async () => {
    const app = createApp({
      db: { query: async () => ({}) },
      logger,
      security: testSecurity,
      rateLimits: { uploadPerWindow: 2 },
      session: session({
        secret: 'test-only-session-secret-change-me-32ch',
        resave: false,
        saveUninitialized: false,
      }),
      mount: (mounted) => {
        mounted.post('/test/as/:id', (req, res) => {
          const id = req.params.id;
          if (id === undefined) {
            res.status(400).end();
            return;
          }
          req.session.user = { id, role: 'driver', mfaVerified: true };
          res.status(204).end();
        });
      },
    });
    const agent = request.agent(app);
    assert.equal(
      (
        await agent
          .post('/test/as/user-load')
          .set('Origin', TEST_APP_ORIGIN)
          .set('Content-Type', 'application/json')
          .send({})
      ).status,
      204,
    );
    assert.equal(
      (
        await agent
          .post('/api/slips')
          .set('Origin', TEST_APP_ORIGIN)
          .set('Content-Type', 'multipart/form-data; boundary=x')
      ).status,
      404,
    );
    assert.equal(
      (
        await agent
          .post('/api/slips')
          .set('Origin', TEST_APP_ORIGIN)
          .set('Content-Type', 'multipart/form-data; boundary=x')
      ).status,
      404,
    );
    const blocked = await agent
      .post('/api/slips')
      .set('Origin', TEST_APP_ORIGIN)
      .set('Content-Type', 'multipart/form-data; boundary=x');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
  });
});
