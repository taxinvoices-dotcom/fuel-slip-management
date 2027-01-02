import { timingSafeEqual } from 'node:crypto';
import { collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';

/** Histogram buckets from 25 ms through the 5 second statement limit. */
export const DURATION_BUCKETS_SECONDS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] as const;

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export const metricsRegistry = new Registry();

collectDefaultMetrics({ register: metricsRegistry });

const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP handler time in seconds, labelled by method, route pattern, and status class.',
  labelNames: ['method', 'route', 'status_class'] as const,
  buckets: [...DURATION_BUCKETS_SECONDS],
  registers: [metricsRegistry],
});

const dbQueryDuration = new Histogram({
  name: 'db_query_duration_seconds',
  help: 'Database statement time in seconds, labelled by a short query name.',
  labelNames: ['query'] as const,
  buckets: [...DURATION_BUCKETS_SECONDS],
  registers: [metricsRegistry],
});

const dbPoolTotal = new Gauge({
  name: 'db_pool_total',
  help: 'Database connections open in this process.',
  registers: [metricsRegistry],
});

const dbPoolIdle = new Gauge({
  name: 'db_pool_idle',
  help: 'Database connections idle in this process.',
  registers: [metricsRegistry],
});

const dbPoolWaiting = new Gauge({
  name: 'db_pool_waiting',
  help: 'Requests waiting for a database connection. A non-zero value under normal load means the pool is too small or a query is too slow.',
  registers: [metricsRegistry],
});

const imageQueueLength = new Gauge({
  name: 'image_queue_length',
  help: 'Slip photos waiting for or running in the sharp queue.',
  registers: [metricsRegistry],
});

const imageQueueRejected = new Gauge({
  name: 'image_queue_rejected_total',
  help: 'Slip photos refused because the sharp queue was already full.',
  registers: [metricsRegistry],
});

const outboxPending = new Gauge({
  name: 'outbox_pending_count',
  help: 'Notification outbox rows still pending.',
  registers: [metricsRegistry],
});

const outboxOldest = new Gauge({
  name: 'outbox_oldest_pending_age_seconds',
  help: 'Age in seconds of the oldest pending notification.',
  registers: [metricsRegistry],
});

const outboxFailed = new Gauge({
  name: 'outbox_failed_total',
  help: 'Notification outbox rows that stopped after the last attempt.',
  registers: [metricsRegistry],
});

let readImageQueueLength: () => number = () => 0;
let imageRejected = 0;

/**
 * WHY: the photo module owns the queue, and this module must not import it. A cycle
 * would load sharp while the registry is still being built. The reader is registered
 * when the photo module loads, and a process that never resizes a photo reports zero.
 */
export function registerImageQueueLength(read: () => number): void {
  readImageQueueLength = read;
}

/**
 * WHY: a refused photo is the signal that phones are retrying. Counting it here keeps
 * the number for the scrape even after the 503 response has finished.
 */
export function noteImageQueueRejected(): void {
  imageRejected += 1;
}

/**
 * WHY: the label is the statement shape, not the parameter values. A slip id inside the
 * label would create one series per slip. Verb plus table stays bounded by the queries
 * the process actually runs.
 */
const QUERY_NAME_CACHE_MAX = 200;
const queryNames = new Map<string, string>();

/**
 * WHY: the hot finance statements are the same text on every poll. Naming them with five
 * regular expressions on each call spends CPU that should answer the next reader. The cache
 * key is the SQL text, which does not include bound values. The map is cleared when it
 * grows past the statements this process actually runs, so a one-off query cannot keep
 * growing the metric labels.
 */
export function queryName(sql: string): string {
  const cached = queryNames.get(sql);
  if (cached !== undefined) {
    return cached;
  }
  const compact = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
    .replace(/'[^']*'/g, '')
    .replace(/\$\d+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const verb = compact.match(/^(select|insert|update|delete|with)/)?.[1] ?? 'query';
  const table =
    compact.match(/\b(?:from|into|update|table)\s+([a-z_][a-z0-9_]*)/)?.[1] ?? 'unknown';
  const name = `${verb}_${table}`;
  if (queryNames.size >= QUERY_NAME_CACHE_MAX) {
    queryNames.clear();
  }
  queryNames.set(sql, name);
  return name;
}

export function observeDbQuery(sql: string, seconds: number): void {
  dbQueryDuration.observe({ query: queryName(sql) }, seconds);
}

/**
 * WHY: req.path contains the slip id. The route template does not. A missing route is
 * one label, unmatched, so a scan of random urls cannot grow the series.
 */
export function routePattern(req: {
  baseUrl?: string;
  route?: { path?: string | readonly string[] };
}): string {
  const raw = req.route?.path;
  const routePath = Array.isArray(raw) ? raw[0] : raw;
  if (typeof routePath !== 'string' || routePath.length === 0) {
    return 'unmatched';
  }
  const base = req.baseUrl ?? '';
  if (routePath === '/') {
    return base.length > 0 ? base : '/';
  }
  return `${base}${routePath.startsWith('/') ? routePath : `/${routePath}`}`;
}

export function statusClass(status: number): string {
  const group = Math.floor(status / 100);
  if (group < 1 || group > 5) {
    return 'other';
  }
  return `${group}xx`;
}

export function observeHttp(input: {
  method: string;
  route: string;
  status: number;
  seconds: number;
}): void {
  const method = METHODS.has(input.method.toUpperCase()) ? input.method.toUpperCase() : 'other';
  httpDuration.observe(
    { method, route: input.route, status_class: statusClass(input.status) },
    input.seconds,
  );
}

/**
 * WHY: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, and loopback are the private ranges a
 * scraper on the host or the VPC uses. A public address is refused unless it also sends
 * the bearer token. An IPv4-mapped IPv6 address is compared as IPv4.
 */
export function isInternalAddress(address: string | undefined): boolean {
  if (address === undefined || address.length === 0) {
    return false;
  }
  const ip = address.replace(/^::ffff:/i, '').toLowerCase();
  if (ip === '127.0.0.1' || ip === '::1') {
    return true;
  }
  if (
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    ip.startsWith('fe80:') ||
    ip.startsWith('fc') ||
    ip.startsWith('fd')
  ) {
    return true;
  }
  const octets = ip.split('.');
  if (octets.length !== 4) {
    return false;
  }
  const second = Number(octets[1]);
  return octets[0] === '172' && second >= 16 && second <= 31;
}

/**
 * WHY: the token is compared in constant time and only when the lengths match. A short
 * mismatch returns before the compare, which is the safe outcome for a wrong secret.
 * The token itself is never written into the response.
 */
export function bearerMatches(
  authorization: string | undefined,
  token: string | undefined,
): boolean {
  if (token === undefined || token.length === 0 || authorization === undefined) {
    return false;
  }
  const prefix = 'Bearer ';
  if (!authorization.startsWith(prefix)) {
    return false;
  }
  const given = Buffer.from(authorization.slice(prefix.length));
  const expected = Buffer.from(token);
  if (given.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(given, expected);
}

/**
 * WHY: a public socket is refused even when it sends a private forwarded address.
 * The proxy sets the client address, and a public client must present the bearer token.
 * Loopback with no public client stays open so a local scrape needs no secret.
 */
export function metricsAllowed(input: {
  socketAddress: string | undefined;
  clientAddress: string | undefined;
  authorization: string | undefined;
  token: string | undefined;
}): boolean {
  if (bearerMatches(input.authorization, input.token)) {
    return true;
  }
  if (!isInternalAddress(input.socketAddress)) {
    return false;
  }
  if (input.clientAddress !== undefined && !isInternalAddress(input.clientAddress)) {
    return false;
  }
  return true;
}

type OutboxRow = {
  pending: number;
  failed: number;
  oldest: number | string | null;
};

/**
 * WHY: the gauges are read at scrape time so a restart does not forget a failed row.
 * The query is a constant. A database that does not answer fails the scrape, which is
 * the signal that the numbers would have been a lie.
 */
export async function renderMetrics(db: {
  query: (text: string) => Promise<unknown>;
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}): Promise<string> {
  if (typeof db.totalCount === 'number') {
    dbPoolTotal.set(db.totalCount);
    dbPoolIdle.set(db.idleCount ?? 0);
    dbPoolWaiting.set(db.waitingCount ?? 0);
  }
  imageQueueLength.set(readImageQueueLength());
  imageQueueRejected.set(imageRejected);
  const result = (await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status = 'pending'))) AS oldest
     FROM notification_outbox`,
  )) as { rows?: OutboxRow[] };
  const row = result.rows?.[0];
  outboxPending.set(row?.pending ?? 0);
  outboxFailed.set(row?.failed ?? 0);
  const oldest = row?.oldest === null || row?.oldest === undefined ? 0 : Number(row.oldest);
  outboxOldest.set(Number.isFinite(oldest) ? oldest : 0);
  return metricsRegistry.metrics();
}
