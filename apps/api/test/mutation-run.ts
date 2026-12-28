import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSharedContainers, stopSharedContainers } from './containers-runtime.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * WHY: each Stryker sandbox would otherwise start Postgres and MinIO again, and a static
 * mutant would pay that startup on every rerun. One pair for the whole mutation run keeps
 * the score the same and lets CI finish.
 */
async function main(): Promise<void> {
  const statePath = resolve(repoRoot, 'apps/api/test/.containers.json');
  process.env.FSMS_CONTAINERS_STATE = statePath;
  const started = await startSharedContainers('script');
  let status = 1;
  try {
    const strykerBin = resolve(repoRoot, 'node_modules/@stryker-mutator/core/bin/stryker.js');
    const child = spawnSync(process.execPath, [strykerBin, 'run', ...process.argv.slice(2)], {
      cwd: repoRoot,
      stdio: 'inherit',
      env: process.env,
    });
    if (child.error) {
      console.error(child.error.message);
      status = 1;
    } else {
      status = child.status ?? 1;
    }
  } finally {
    await stopSharedContainers(started);
  }
  process.exit(status);
}

await main();
