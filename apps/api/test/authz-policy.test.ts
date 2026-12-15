import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import express, { type Router } from 'express';
import {
  listRoutes,
  loadActiveAccount,
  mountRouter,
  resetActiveUserCache,
  route,
  type ActiveAccount,
} from '../src/middleware/authz.ts';

const driver: ActiveAccount = { id: 'user-1', role: 'driver', isActive: true };

describe('route policy', () => {
  it('reports a route that was not registered with a policy', () => {
    const app = express();
    const child: Router = express.Router();
    route(child, 'post', '/login', 'public', (_req, res) => {
      res.end();
    });
    child.post('/raw', (_req, res) => {
      res.end();
    });
    mountRouter(app, '/api/auth', child);

    const listed = listRoutes(app);
    const missing = listed.filter((entry) => entry.policy === undefined);
    assert.deepEqual(
      missing.map((entry) => `${entry.method} ${entry.path}`),
      ['POST /api/auth/raw'],
    );
    assert.equal(
      listed.some((entry) => entry.path === '/api/auth/login' && entry.policy === 'public'),
      true,
    );
  });
});

describe('active user cache', () => {
  beforeEach(() => {
    resetActiveUserCache();
  });

  it('reuses a row for sixty seconds and loads again on the next tick', async () => {
    let calls = 0;
    const load = async (): Promise<ActiveAccount | null> => {
      calls += 1;
      return driver;
    };
    assert.equal(await loadActiveAccount('user-1', 0, load), driver);
    assert.equal(await loadActiveAccount('user-1', 59_999, load), driver);
    assert.equal(calls, 1);
    assert.equal((await loadActiveAccount('user-1', 60_000, load))?.isActive, true);
    assert.equal(calls, 2);
  });

  it('keeps a disabled row cached so a re-enable is not seen inside the minute', async () => {
    let active = false;
    const load = async (): Promise<ActiveAccount | null> => {
      return { id: 'user-1', role: 'driver', isActive: active };
    };
    assert.equal((await loadActiveAccount('user-1', 0, load))?.isActive, false);
    active = true;
    assert.equal((await loadActiveAccount('user-1', 1_000, load))?.isActive, false);
    assert.equal((await loadActiveAccount('user-1', 60_000, load))?.isActive, true);
  });
});
