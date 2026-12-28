import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSharedContainers, stopSharedContainers } from './containers-runtime.ts';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(apiRoot, '../..');
const RUNS = 5;

/**
 * WHY: a suite that passes once can still depend on leftover rows or the clock. Five
 * shuffled runs in a row fail if any run depends on order or on another file's data.
 */
async function main(): Promise<void> {
  const started = await startSharedContainers('script');
  let status = 0;
  try {
    const vitestBin = resolve(repoRoot, 'node_modules/vitest/vitest.mjs');
    for (let run = 1; run <= RUNS; run += 1) {
      console.log(`Integration run ${run} of ${RUNS}`);
      const child = spawnSync(process.execPath, [vitestBin, 'run', '--sequence.shuffle'], {
        cwd: apiRoot,
        stdio: 'inherit',
        env: process.env,
      });
      if (child.error) {
        console.error(child.error.message);
        status = 1;
        break;
      }
      if ((child.status ?? 1) !== 0) {
        status = child.status ?? 1;
        break;
      }
    }
  } finally {
    await stopSharedContainers(started);
  }
  process.exit(status);
}

await main();
