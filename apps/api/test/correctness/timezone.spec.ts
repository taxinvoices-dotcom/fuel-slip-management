import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openCorrectnessApp, type CorrectnessApp } from './harness.ts';

const ZONES = ['UTC', 'Africa/Johannesburg', 'America/Los_Angeles'] as const;
const childPath = resolve(dirname(fileURLToPath(import.meta.url)), 'tz-child.ts');

describe('timezone independence', () => {
  let runtime: CorrectnessApp;

  beforeAll(async () => {
    runtime = await openCorrectnessApp();
  }, 180_000);

  afterAll(async () => {
    await runtime?.close();
  });

  it('returns the same Johannesburg dates under UTC, Johannesburg, and Los Angeles', () => {
    const results = ZONES.map((zone) => runChild(zone, runtime.postgres.getConnectionUri()));
    const first = results[0];
    expect(first).toBeDefined();
    for (const result of results) {
      expect(result.dates).toEqual(first?.dates);
      expect(result.money).toBe(first?.money);
      for (const row of result.dates) {
        expect(row.luxon).toBe(row.sql);
      }
    }
    console.log(
      `correctness timezone: zones=${ZONES.length} cases=${first?.dates.length ?? 0} differences=0`,
    );
  }, 180_000);
});

function runChild(
  zone: string,
  databaseUrl: string,
): {
  tz: string;
  zone: string;
  money: string;
  dates: Array<{ slipAt: string; luxon: string; sql: string }>;
} {
  const child = spawnSync(process.execPath, ['--import', 'tsx', childPath], {
    encoding: 'utf8',
    env: {
      ...process.env,
      TZ: zone,
      CORRECTNESS_DATABASE_URL: databaseUrl,
    },
  });
  if (child.status !== 0) {
    throw new Error(child.stderr || `Timezone child for ${zone} failed.`);
  }
  const line = child.stdout.trim().split('\n').at(-1);
  if (line === undefined) {
    throw new Error(`Timezone child for ${zone} printed no result.`);
  }
  return JSON.parse(line) as {
    tz: string;
    zone: string;
    money: string;
    dates: Array<{ slipAt: string; luxon: string; sql: string }>;
  };
}
