import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shutdownServer } from '../src/server.ts';

describe('shutdownServer', () => {
  it('stops accepting, closes the pool, then exits 0', async () => {
    const messages: string[] = [];
    let closed = false;
    let ended = false;
    let exitCode: number | undefined;

    shutdownServer({
      signal: 'SIGTERM',
      server: {
        close: (callback) => {
          closed = true;
          callback();
        },
      },
      pool: {
        end: async () => {
          ended = true;
        },
      },
      logger: {
        info: (object, message) => {
          messages.push(typeof object === 'string' ? object : (message ?? ''));
        },
        error: (message) => {
          messages.push(typeof message === 'string' ? message : 'error');
        },
        flush: (callback) => {
          callback();
        },
      },
      exit: (code) => {
        exitCode = code;
      },
    });

    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(closed, true);
    assert.equal(ended, true);
    assert.deepEqual(messages, ['shutting down', 'shutdown complete']);
    assert.equal(exitCode, 0);
  });
});
