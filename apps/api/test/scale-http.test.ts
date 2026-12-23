import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCALE_FETCH_TIMEOUT_MS,
  SCALE_UPLOAD_DEADLINE_MS,
  fetchWithTimeout,
  uploadRetryDelayMs,
  uploadShouldRetry,
} from './scale-http.ts';

describe('scale upload retry', () => {
  it('retries a proxy 504 and a busy 503, and stops on a stored slip', () => {
    assert.equal(uploadShouldRetry(504, null), true);
    assert.equal(uploadShouldRetry(503, '3'), true);
    assert.equal(uploadShouldRetry(429, '12'), true);
    assert.equal(uploadShouldRetry(201, null), false);
    assert.equal(uploadShouldRetry(409, null), false);
    assert.equal(uploadShouldRetry(503, null), true);
    assert.equal(uploadShouldRetry(429, null), false);
  });

  it('waits the Retry-After the API named', () => {
    assert.equal(uploadRetryDelayMs(503, '3', 0), 3000);
    assert.equal(uploadRetryDelayMs(429, '12', 4), 12_000);
    assert.equal(uploadRetryDelayMs(504, null, 1), 800);
  });

  it('gives up a hung request before the upload deadline', async () => {
    const server = createServer((_req, res) => {
      setTimeout(() => {
        res.statusCode = 204;
        res.end();
      }, 200);
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    try {
      await assert.rejects(
        () => fetchWithTimeout(`http://127.0.0.1:${address.port}/hang`, { method: 'GET' }, 30),
        (error: unknown) => error instanceof Error && error.name === 'TimeoutError',
      );
    } finally {
      await new Promise<void>((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      });
    }
  });

  it('keeps the fetch budget above the proxy header wait, and the upload budget above a 12 minute stall', () => {
    assert.ok(SCALE_FETCH_TIMEOUT_MS > 150_000);
    assert.ok(SCALE_UPLOAD_DEADLINE_MS > 12 * 60_000);
    assert.ok(SCALE_UPLOAD_DEADLINE_MS > SCALE_FETCH_TIMEOUT_MS);
  });
});

describe('scale proxy forwarded address', () => {
  it('copies the test address so a lock check is not one shared login bucket', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const caddy = readFileSync(resolve(root, 'deploy/Caddyfile.scale'), 'utf8');
    assert.match(caddy, /header_up X-Forwarded-For \{http\.request\.header\.X-Forwarded-For\}/);
    assert.match(caddy, /@forwarded header X-Forwarded-For \*/);
  });
});
