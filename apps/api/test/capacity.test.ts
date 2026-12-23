import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RequestHandler } from 'express';
import pino from 'pino';
import { createApp } from '../src/app.ts';
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_POOL_MAX,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  createPool,
  poolCounts,
} from '../src/db/pool.ts';
import { POOL_CHECKOUT_TIMEOUT_MESSAGE, poolCheckoutTimedOut } from '../src/db/pool-timeout.ts';
import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS } from '../src/http-timeouts.ts';
import {
  EVENT_LOOP_OVERLOAD_MS,
  UPLOAD_RETRY_AFTER_SECONDS,
  startEventLoopDelayMonitor,
  uploadIsOverloaded,
  uploadOverloadGuard,
} from '../src/middleware/overload.ts';
import { TEST_APP_ORIGIN, testSecurity } from './app-security.ts';

type GuardResult = {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  nexted: boolean;
};

function runGuard(method: string, path: string, meanMs: number): GuardResult {
  const guard: RequestHandler = uploadOverloadGuard(() => meanMs);
  const headers: Record<string, string> = {};
  const result: GuardResult = { status: 0, body: undefined, headers, nexted: false };
  const res = {
    locals: { requestId: 'req-capacity' },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    status(code: number) {
      result.status = code;
      return this;
    },
    json(payload: unknown) {
      result.body = payload;
    },
  };
  guard({ method, path } as never, res as never, () => {
    result.nexted = true;
  });
  return result;
}

/**
 * WHY: the sampler only sees a stall that happens on this turn. A timer or a promise
 * would let the loop run, and the upload would stay open.
 */
function blockEventLoop(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // The stall is the measurement. Yielding here would hide it from the sampler.
  }
}

async function postUpload(base: string): Promise<{ status: number; retryAfter: string | null }> {
  const response = await fetch(`${base}/api/slips`, {
    method: 'POST',
    headers: {
      Origin: TEST_APP_ORIGIN,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  return { status: response.status, retryAfter: response.headers.get('retry-after') };
}

describe('pool and keep-alive', () => {
  it('defaults the pool to DB_POOL_MAX 10 and reports total, idle, and waiting', async () => {
    const pool = createPool('postgresql://fsms:test-only-password@127.0.0.1:1/fsms');
    assert.equal(pool.options.max, DEFAULT_POOL_MAX);
    assert.equal(DEFAULT_POOL_MAX, 10);
    assert.equal(pool.options.statement_timeout, DEFAULT_STATEMENT_TIMEOUT_MS);
    assert.equal(pool.options.connectionTimeoutMillis, DEFAULT_CONNECTION_TIMEOUT_MS);
    assert.equal(DEFAULT_STATEMENT_TIMEOUT_MS, 5_000);
    assert.equal(DEFAULT_CONNECTION_TIMEOUT_MS, 2_000);
    const sized = createPool('postgresql://fsms:test-only-password@127.0.0.1:1/fsms', 4, {
      statementTimeoutMs: 30_000,
      connectionTimeoutMs: 15_000,
    });
    assert.equal(sized.options.max, 4);
    assert.equal(sized.options.statement_timeout, 30_000);
    assert.equal(sized.options.connectionTimeoutMillis, 15_000);
    assert.deepEqual(poolCounts({ totalCount: 4, idleCount: 3, waitingCount: 1 }), {
      total: 4,
      idle: 3,
      waiting: 1,
    });
    await pool.end();
    await sized.end();
  });

  it('treats a full-pool wait as busy and a refused connect as down', () => {
    assert.equal(poolCheckoutTimedOut(new Error(POOL_CHECKOUT_TIMEOUT_MESSAGE)), true);
    assert.equal(
      poolCheckoutTimedOut(new Error('Connection terminated due to connection timeout')),
      false,
    );
    assert.equal(poolCheckoutTimedOut(new Error('connect ECONNREFUSED')), false);
  });

  it('keeps the socket timeouts longer than a 60 second load balancer idle timeout', () => {
    assert.equal(KEEP_ALIVE_TIMEOUT_MS, 65_000);
    assert.equal(HEADERS_TIMEOUT_MS, 66_000);
    assert.ok(KEEP_ALIVE_TIMEOUT_MS > 60_000);
    assert.ok(HEADERS_TIMEOUT_MS > KEEP_ALIVE_TIMEOUT_MS);
  });
});

describe('upload overload guard', () => {
  it('returns 503 and Retry-After 3 only for the upload route', () => {
    assert.equal(uploadIsOverloaded(EVENT_LOOP_OVERLOAD_MS), false);
    assert.equal(uploadIsOverloaded(EVENT_LOOP_OVERLOAD_MS + 1), true);

    const blocked = runGuard('POST', '/api/slips', 201);
    assert.equal(blocked.nexted, false);
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers['Retry-After'], String(UPLOAD_RETRY_AFTER_SECONDS));
    assert.deepEqual(blocked.body, {
      error: {
        code: 'OVERLOADED',
        message: 'The server is busy. Send the slip again in a few seconds.',
        requestId: 'req-capacity',
      },
    });

    assert.equal(runGuard('POST', '/api/slips', 200).nexted, true);
    assert.equal(runGuard('GET', '/api/slips', 500).nexted, true);
    assert.equal(runGuard('GET', '/api/finance/totals/summary', 500).nexted, true);
    assert.equal(runGuard('POST', '/api/auth/login', 500).nexted, true);
  });

  it('returns 503 for an upload after a stall while /healthz stays fast', async () => {
    const monitor = startEventLoopDelayMonitor();
    const app = createApp({
      db: { query: async () => ({}) },
      logger: pino({ level: 'silent' }),
      security: testSecurity,
      eventLoopDelayMs: monitor.meanMs,
    });
    const server = app.listen(0);
    try {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const base = `http://127.0.0.1:${address.port}`;

      const calm = await postUpload(base);
      assert.notEqual(calm.status, 503);

      // The first sample resets the histogram. The stall then fills the next seconds.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      // WHY: a one-second stall can publish a mean under 200 ms while the test server is
      // open, and a stall that yields lets the next calm second hide it. Eight continuous
      // seconds crosses the same 200 ms limit the upload guard uses. Three tries cover a
      // sample that lands just under the line. The mean is read before the next request,
      // because that request lets a calm second replace the stall sample.
      let overloadedMean = monitor.meanMs();
      for (let attempt = 0; attempt < 3 && overloadedMean <= EVENT_LOOP_OVERLOAD_MS; attempt += 1) {
        blockEventLoop(8000);
        const sampleDeadline = Date.now() + 2_000;
        while (monitor.meanMs() <= EVENT_LOOP_OVERLOAD_MS && Date.now() < sampleDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        overloadedMean = monitor.meanMs();
      }

      const upload = await postUpload(base);
      const healthStarted = performance.now();
      const health = await fetch(`${base}/healthz`);
      const healthMs = performance.now() - healthStarted;

      assert.ok(
        overloadedMean > EVENT_LOOP_OVERLOAD_MS,
        `loop mean was ${overloadedMean.toFixed(1)} ms`,
      );
      assert.equal(upload.status, 503);
      assert.equal(upload.retryAfter, String(UPLOAD_RETRY_AFTER_SECONDS));
      assert.equal(health.status, 200);
      assert.ok(healthMs < 100, `/healthz took ${healthMs.toFixed(1)} ms`);
      console.log(
        `overload check: upload ${upload.status} Retry-After ${upload.retryAfter}; /healthz ${health.status} in ${healthMs.toFixed(1)} ms; loop mean ${overloadedMean.toFixed(1)} ms`,
      );
    } finally {
      monitor.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('Dockerfile thread pool', () => {
  it('sets UV_THREADPOOL_SIZE to 8 because Argon2 and sharp share it', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const docker = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    assert.match(docker, /ENV UV_THREADPOOL_SIZE=8/);
    assert.match(docker, /Argon2/);
    assert.match(docker, /sharp/);
  });
});
