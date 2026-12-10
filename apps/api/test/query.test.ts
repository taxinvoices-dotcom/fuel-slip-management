import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createQuery } from '../src/db/pool.ts';

describe('query log', () => {
  it('logs the statement and the duration, and leaves the parameter values out', async () => {
    const lines: Array<{ level: string; sql: string; durationMs: number; extra: string }> = [];
    let seen: readonly unknown[] = [];
    const query = createQuery({
      now: (() => {
        const marks = [0, 10];
        return () => marks.shift() ?? 0;
      })(),
      logger: {
        debug: (fields) => {
          lines.push({ level: 'debug', sql: fields.sql, durationMs: fields.durationMs, extra: '' });
        },
        warn: (fields) => {
          lines.push({ level: 'warn', sql: fields.sql, durationMs: fields.durationMs, extra: '' });
        },
      },
      run: (text, params) => {
        seen = params ?? [];
        return Promise.resolve({ rows: [{ text }] });
      },
    });

    const rows = await query<{ text: string }>('SELECT $1 AS secret', ['125.50']);
    assert.equal(rows[0]?.text, 'SELECT $1 AS secret');
    assert.deepEqual(seen, ['125.50']);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.level, 'debug');
    assert.equal(lines[0]?.sql, 'SELECT $1 AS secret');
    assert.equal(lines[0]?.durationMs, 10);
    assert.equal(JSON.stringify(lines).includes('125.50'), false);
  });

  it('warns when a statement takes longer than 200 ms', async () => {
    const levels: string[] = [];
    const query = createQuery({
      now: (() => {
        const marks = [0, 250];
        return () => marks.shift() ?? 0;
      })(),
      logger: {
        debug: () => levels.push('debug'),
        warn: () => levels.push('warn'),
      },
      run: () => Promise.resolve({ rows: [] }),
    });

    await query('SELECT 1');
    assert.deepEqual(levels, ['warn']);
  });
});
