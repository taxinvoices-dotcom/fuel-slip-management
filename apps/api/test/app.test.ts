import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { createApp, type Queryable } from '../src/app.ts';
import { AppError } from '../src/lib/errors.ts';

loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env') });

const logger = pino({ level: 'silent' });

function appWith(db: Queryable, captureException?: (error: unknown) => void) {
  return createApp({
    db,
    logger,
    captureException,
    mount: (app) => {
      app.get('/boom', () => {
        throw new Error('SELECT secret FROM users');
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
  });

  it('returns ok from /readyz when the database answers', async () => {
    const databaseUrl = process.env.DATABASE_URL;
    assert.ok(databaseUrl, 'DATABASE_URL is required for the readiness test');
    const pool = new Pool({ connectionString: databaseUrl });
    try {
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
});
