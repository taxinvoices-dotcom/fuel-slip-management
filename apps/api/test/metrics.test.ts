import { assert, describe, it } from './node-compat.ts';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.ts';
import {
  DURATION_BUCKETS_SECONDS,
  isInternalAddress,
  metricsAllowed,
  queryName,
  routePattern,
} from '../src/metrics.ts';
import { route } from '../src/middleware/authz.ts';
import { attachRequestId, SENTRY_TRACES_SAMPLE_RATE } from '../src/sentry.ts';
import { testSecurity } from './app-security.ts';

const SLIP_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'metrics-token-test';
const PUBLIC_IP = '203.0.113.50';

function appFor(nodeEnv?: 'test' | 'production') {
  return createApp({
    db: {
      async query() {
        return { rows: [{ pending: 2, failed: 1, oldest: 12 }] };
      },
      totalCount: 3,
      idleCount: 2,
      waitingCount: 0,
    },
    logger: pino({ level: 'silent' }),
    security: testSecurity,
    metricsToken: TOKEN,
    nodeEnv,
    mount: (expressApp) => {
      route(expressApp, 'get', '/api/slips/:id', 'public', (_req, res) => {
        res.status(200).json({ ok: true });
      });
    },
  });
}

describe('metrics access', () => {
  it('treats loopback and private ranges as internal', () => {
    assert.equal(isInternalAddress('127.0.0.1'), true);
    assert.equal(isInternalAddress('::ffff:10.0.0.8'), true);
    assert.equal(isInternalAddress('192.168.1.9'), true);
    assert.equal(isInternalAddress('172.16.0.1'), true);
    assert.equal(isInternalAddress('172.32.0.1'), false);
    assert.equal(isInternalAddress(PUBLIC_IP), false);
  });

  it('allows a private socket or a bearer token, and refuses a public client', () => {
    assert.equal(
      metricsAllowed({
        socketAddress: '203.0.113.8',
        clientAddress: '203.0.113.8',
        authorization: undefined,
        token: TOKEN,
      }),
      false,
    );
    assert.equal(
      metricsAllowed({
        socketAddress: '127.0.0.1',
        clientAddress: PUBLIC_IP,
        authorization: undefined,
        token: TOKEN,
      }),
      false,
    );
    assert.equal(
      metricsAllowed({
        socketAddress: '203.0.113.8',
        clientAddress: PUBLIC_IP,
        authorization: `Bearer ${TOKEN}`,
        token: TOKEN,
      }),
      true,
    );
  });

  it('refuses an unauthenticated request from a public address', async () => {
    const app = appFor();
    const refused = await request(app).get('/metrics').set('X-Forwarded-For', PUBLIC_IP);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.error.code, 'UNAUTHENTICATED');
    assert.equal(JSON.stringify(refused.body).includes(TOKEN), false);

    const allowed = await request(app)
      .get('/metrics')
      .set('X-Forwarded-For', PUBLIC_IP)
      .set('Authorization', `Bearer ${TOKEN}`);
    assert.equal(allowed.status, 200);
    assert.match(allowed.text, /http_request_duration_seconds/);
    assert.match(allowed.text, /db_pool_total/);
    assert.match(allowed.text, /db_pool_idle/);
    assert.match(allowed.text, /db_pool_waiting/);
    assert.match(allowed.text, /db_query_duration_seconds/);
    assert.match(allowed.text, /image_queue_length/);
    assert.match(allowed.text, /image_queue_rejected_total/);
    assert.match(allowed.text, /outbox_pending_count/);
    assert.match(allowed.text, /outbox_oldest_pending_age_seconds/);
    assert.match(allowed.text, /outbox_failed_total/);
    assert.match(allowed.text, /nodejs_eventloop_lag/);
    assert.match(allowed.text, /nodejs_heap_size_total_bytes|process_resident_memory_bytes/);
    assert.equal(allowed.headers['cache-control'], 'no-store');
  });
});

describe('route labels', () => {
  it('records the route pattern and not the slip id', async () => {
    const app = appFor();
    const slip = await request(app).get(`/api/slips/${SLIP_ID}`);
    assert.equal(slip.status, 200);
    const metrics = await request(app).get('/metrics');
    assert.equal(metrics.status, 200);
    assert.match(metrics.text, /route="\/api\/slips\/:id"/);
    assert.equal(metrics.text.includes(SLIP_ID), false);
    assert.equal(
      routePattern({ baseUrl: '/api/slips', route: { path: '/:id' } }),
      '/api/slips/:id',
    );
    assert.equal(routePattern({}), 'unmatched');
  });

  it('names a query without the slip id', () => {
    const name = queryName(`SELECT id FROM fuel_slips WHERE id = '${SLIP_ID}'`);
    assert.equal(name, 'select_fuel_slips');
    assert.equal(name.includes(SLIP_ID), false);
    assert.equal(
      queryName(`SELECT id FROM fuel_slips WHERE id = '${SLIP_ID}'`),
      'select_fuel_slips',
    );
    assert.equal(queryName('SELECT sess FROM session WHERE sid = $1'), 'select_session');
    assert.equal(DURATION_BUCKETS_SECONDS[0], 0.025);
    assert.equal(DURATION_BUCKETS_SECONDS.at(-1), 5);
  });
});

describe('debug headers and tracing', () => {
  it('sends Server-Timing outside production and omits it in production', async () => {
    const dev = await request(appFor('test')).get('/healthz');
    assert.equal(dev.status, 200);
    assert.match(String(dev.headers['server-timing']), /^total;dur=\d/);

    const production = await request(appFor('production')).get('/healthz');
    assert.equal(production.status, 200);
    assert.equal(production.headers['server-timing'], undefined);
  });

  it('attaches the request id to a Sentry event and drops the body', () => {
    assert.equal(SENTRY_TRACES_SAMPLE_RATE, 0.1);
    const event = attachRequestId({
      tags: {} as Record<string, unknown>,
      request: {
        headers: { 'x-request-id': 'req-metrics' },
        data: { email: 'driver@example.com' },
        cookies: { fsid: 'secret-cookie' },
      },
    });
    assert.equal(event.tags?.request_id, 'req-metrics');
    assert.equal(event.request?.data, undefined);
    assert.equal(event.request?.cookies, undefined);
    assert.equal(JSON.stringify(event).includes('driver@example.com'), false);
    assert.equal(JSON.stringify(event).includes('secret-cookie'), false);
  });
});
