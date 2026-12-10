import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), 'migrations');

/**
 * WHY: one runner is used by the npm script and by the schema tests. A second copy would
 * apply a different folder or stop after one file, and a down step would leave tables behind.
 * count is a number of files, not a timestamp, so down removes every migration rather than
 * none of them.
 */
export async function runMigrations(
  databaseUrl: string,
  direction: 'up' | 'down',
  log: (message: string) => void = () => undefined,
): Promise<void> {
  await runner({
    databaseUrl,
    dir: migrationsDir,
    direction,
    count: Number.POSITIVE_INFINITY,
    timestamp: false,
    migrationsTable: 'pgmigrations',
    log,
  });
}
