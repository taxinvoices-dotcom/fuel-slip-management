import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { assert, describe, it } from './node-compat.ts';
import pino from 'pino';
import request from 'supertest';
import { createApp } from '../src/app.ts';
import {
  ASSET_CACHE_CONTROL,
  SHELL_CACHE_CONTROL,
  cacheControlFor,
  fileInsideRoot,
  nextSendError,
  preferredEncoding,
} from '../src/web-static.ts';
import { testSecurity } from './app-security.ts';

const SCRIPT = 'window.fuelSlip = 1;\n';
const PAGE = '<!doctype html><title>Fuel slips</title>';
const WORKER = 'self.fuelSlipWorker = true;\n';

function webApp() {
  const root = mkdtempSync(join(tmpdir(), 'fsms-web-'));
  writeFileSync(join(root, 'index.html'), PAGE);
  writeFileSync(join(root, 'sw.js'), WORKER);
  const assets = join(root, 'assets');
  mkdirSync(assets);
  writeFileSync(join(assets, 'app.js'), SCRIPT);
  writeFileSync(join(assets, 'app.js.br'), brotliCompressSync(SCRIPT));
  writeFileSync(join(assets, 'app.js.gz'), gzipSync(SCRIPT));
  const app = createApp({
    db: { query: async () => ({}) },
    logger: pino({ level: 'silent' }),
    security: testSecurity,
    webRoot: root,
  });
  return { app, root };
}

describe('web cache rules', () => {
  it('prefers Brotli, then gzip, and ignores a refused encoding', () => {
    assert.equal(preferredEncoding(undefined), null);
    assert.equal(preferredEncoding('gzip, deflate, br'), 'br');
    assert.equal(preferredEncoding('gzip'), 'gzip');
    assert.equal(preferredEncoding('br;q=0, gzip;q=1'), 'gzip');
    assert.equal(preferredEncoding('br;q=0'), null);
  });

  it('caches hashed assets for a year and revalidates the shell', () => {
    assert.equal(cacheControlFor('C:/app/dist/assets/app.js'), ASSET_CACHE_CONTROL);
    assert.equal(cacheControlFor('C:/app/dist/index.html'), SHELL_CACHE_CONTROL);
    assert.equal(cacheControlFor('C:/app/dist/sw.js'), SHELL_CACHE_CONTROL);
  });

  it('drops an aborted download and still reports any other send error', () => {
    const seen: unknown[] = [];
    const next = (error?: unknown) => {
      seen.push(error);
    };
    nextSendError(Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }), next);
    nextSendError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }), next);
    const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
    nextSendError(missing, next);
    assert.deepEqual(seen, [missing]);
  });

  it('refuses a path that leaves the web root', () => {
    const { root } = webApp();
    assert.equal(fileInsideRoot(root, '/../secret.txt'), undefined);
    assert.equal(
      fileInsideRoot(root, '/assets/app.js')?.endsWith(`${join('assets', 'app.js')}`),
      true,
    );
  });
});

function headerValue(
  headers: NodeJS.Dict<string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function fetchRaw(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: NodeJS.Dict<string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('production web app', () => {
  it('serves a precompressed asset, the shell, and an SPA route', async () => {
    const { app } = webApp();
    const server = app.listen(0);
    const address = server.address() as AddressInfo;
    try {
      const brotli = await fetchRaw(address.port, '/assets/app.js', {
        'Accept-Encoding': 'br, gzip',
      });
      assert.equal(brotli.status, 200);
      assert.equal(headerValue(brotli.headers, 'content-encoding'), 'br');
      assert.equal(
        headerValue(brotli.headers, 'content-type')?.startsWith('application/javascript'),
        true,
      );
      assert.equal(headerValue(brotli.headers, 'cache-control'), ASSET_CACHE_CONTROL);
      assert.equal(brotliDecompressSync(brotli.body).toString(), SCRIPT);

      const gzip = await fetchRaw(address.port, '/assets/app.js', { 'Accept-Encoding': 'gzip' });
      assert.equal(gzip.status, 200);
      assert.equal(headerValue(gzip.headers, 'content-encoding'), 'gzip');
      assert.equal(gunzipSync(gzip.body).toString(), SCRIPT);

      const plain = await fetchRaw(address.port, '/assets/app.js', {});
      assert.equal(plain.status, 200);
      assert.equal(headerValue(plain.headers, 'content-encoding'), undefined);
      assert.equal(plain.body.toString(), SCRIPT);

      const shell = await fetchRaw(address.port, '/sw.js', {});
      assert.equal(shell.status, 200);
      assert.equal(headerValue(shell.headers, 'cache-control'), SHELL_CACHE_CONTROL);
      assert.equal(shell.body.toString(), WORKER);

      const route = await fetchRaw(address.port, '/login', {});
      assert.equal(route.status, 200);
      assert.equal(headerValue(route.headers, 'cache-control'), SHELL_CACHE_CONTROL);
      assert.equal(route.body.toString(), PAGE);

      const health = await fetchRaw(address.port, '/healthz', {});
      assert.equal(health.status, 200);
      assert.equal(health.body.toString().includes('"status":"ok"'), true);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('marks every /api response no-store and does not return the shell', async () => {
    const { app } = webApp();
    const missing = await request(app).get('/api/missing');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers['cache-control'], 'no-store');
    assert.equal(missing.body.error.code, 'NOT_FOUND');
  });

  it('keeps a JSON 404 when the web build is not mounted', async () => {
    const app = createApp({
      db: { query: async () => ({}) },
      logger: pino({ level: 'silent' }),
      security: testSecurity,
    });
    const missing = await request(app).get('/login');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');
  });
});
