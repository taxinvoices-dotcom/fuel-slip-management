import { assert, describe, it } from './node-compat.ts';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { createApp, type Queryable } from '../src/app.ts';
import { AppError } from '../src/lib/errors.ts';
import { testSecurity } from './app-security.ts';
import { containersAreRunning, readContainersState } from './containers-state.ts';

const logger = pino({ level: 'silent' });

/**
 * WHY: the readiness check has to open a real database, and that address must not come from
 * a private .env. CI sets DATABASE_URL. Every other machine uses the public Compose dummy,
 * so the test does the same work with or without a developer's env file.
 */
function readinessDatabaseUrl(): string {
  // WHY: the API test script starts Postgres in Testcontainers before this file runs.
  // Using that address means CI does not need a second database service.
  if (containersAreRunning()) {
    return readContainersState().postgresUrl;
  }
  const configured = process.env.DATABASE_URL;
  if (configured !== undefined && configured.length > 0) {
    return configured;
  }
  return 'postgresql://fsms:fsms_dev_password@localhost:5432/fsms';
}

function appWith(db: Queryable, captureException?: (error: unknown) => void) {
  return createApp({
    db,
    logger,
    security: testSecurity,
    captureException,
    mount: (app) => {
      app.get('/boom', () => {
        throw new Error('SELECT secret FROM users');
      });
      app.get('/pool-busy', () => {
        throw new Error('timeout exceeded when trying to connect');
      });
      app.get('/known', () => {
        throw new AppError('TEAPOT', 418, 'Short and stout');
      });
    },
  });
}

describe('health', () => {
  it('returns ok from /healthz without a database', async () => {
    const response = await request(appWith({ query: async () => ({}) })).get('/healthz');
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'ok');
    assert.equal(response.headers.etag, undefined);
  });

  it('still sets a request id when access logs are off', async () => {
    const app = createApp({
      db: { query: async () => ({}) },
      logger: pino({ level: 'warn' }),
      security: testSecurity,
    });
    const response = await request(app).get('/healthz');
    assert.equal(response.status, 200);
    const requestId = response.headers['x-request-id'];
    assert.equal(typeof requestId, 'string');
    assert.equal((requestId ?? '').length > 0, true);
  });

  it('returns ok from /readyz when the database answers', async () => {
    const pool = new Pool({ connectionString: readinessDatabaseUrl() });
    try {
      // WHY: the first connection to a local database can take longer than the one-second
      // readiness budget. Opening it here leaves an idle connection, so /readyz measures the
      // query rather than the time spent finding Postgres.
      await pool.query('SELECT 1');
      const response = await request(appWith(pool)).get('/readyz');
      assert.equal(response.status, 200);
      assert.equal(response.body.status, 'ok');
    } finally {
      await pool.end();
    }
  });

  it('returns 503 from /readyz when the database cannot be reached', async () => {
    const pool = new Pool({
      connectionString: 'postgresql://fsms:secret@127.0.0.1:1/fsms',
      connectionTimeoutMillis: 500,
    });
    try {
      const response = await request(appWith(pool)).get('/readyz');
      assert.equal(response.status, 503);
      assert.equal(response.body.error.code, 'NOT_READY');
      assert.equal(JSON.stringify(response.body).includes('stack'), false);
    } finally {
      await pool.end();
    }
  });
});

describe('errors', () => {
  it('returns JSON 404 for an unknown route', async () => {
    const response = await request(appWith({ query: async () => ({}) })).get('/missing');
    assert.equal(response.status, 404);
    assert.equal(response.body.error.code, 'NOT_FOUND');
    assert.equal(typeof response.body.error.requestId, 'string');
    assert.equal(response.headers['x-request-id'], response.body.error.requestId);
  });

  it('hides the stack and the SQL when a route throws', async () => {
    const captured: unknown[] = [];
    const response = await request(
      appWith({ query: async () => ({}) }, (error) => {
        captured.push(error);
      }),
    ).get('/boom');

    assert.equal(response.status, 500);
    assert.deepEqual(Object.keys(response.body.error).sort(), ['code', 'message', 'requestId']);
    assert.equal(response.body.error.code, 'INTERNAL');
    assert.equal(response.body.error.message.includes('SELECT'), false);
    assert.equal(JSON.stringify(response.body).includes('stack'), false);
    assert.equal(captured.length, 1);
  });

  it('returns the AppError code and message', async () => {
    const response = await request(appWith({ query: async () => ({}) })).get('/known');
    assert.equal(response.status, 418);
    assert.equal(response.body.error.code, 'TEAPOT');
    assert.equal(response.body.error.message, 'Short and stout');
  });

  it('returns 503 when the pool wait times out', async () => {
    const captured: unknown[] = [];
    const response = await request(
      appWith({ query: async () => ({}) }, (error) => {
        captured.push(error);
      }),
    ).get('/pool-busy');

    assert.equal(response.status, 503);
    assert.equal(response.headers['retry-after'], '3');
    assert.equal(response.body.error.code, 'OVERLOADED');
    assert.equal(JSON.stringify(response.body).includes('timeout exceeded'), false);
    assert.equal(captured.length, 0);
  });
});
