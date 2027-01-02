import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSharedContainers, stopSharedContainers } from './containers-runtime.ts';

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(apiRoot, '../..');

const nodeTests = [
  '../../scripts/seed.test.ts',
  '../../scripts/explain-hot-queries.test.ts',
  '../../scripts/load-plan.test.ts',
];

/**
 * WHY: a failed child must fail the script, and the containers still have to stop. Leaving
 * them running would make the next run reuse a database the previous run already dirtied.
 */
function run(command: string, args: string[]): number {
  const child = spawnSync(command, args, {
    cwd: apiRoot,
    stdio: 'inherit',
    env: process.env,
    shell: false,
  });
  if (child.error) {
    console.error(child.error.message);
    return 1;
  }
  return child.status ?? 1;
}

async function main(): Promise<void> {
  const started = await startSharedContainers('script');
  let status = 1;
  try {
    status = run(process.execPath, [
      resolve(repoRoot, 'scripts/run-node-tests.mjs'),
      'api',
      ...nodeTests,
    ]);
    if (status === 0) {
      const vitestBin = resolve(repoRoot, 'node_modules/vitest/vitest.mjs');
      status = run(process.execPath, [vitestBin, 'run', '--coverage', '--sequence.shuffle']);
    }
  } finally {
    await stopSharedContainers(started);
  }
  process.exit(status);
}

await main();
