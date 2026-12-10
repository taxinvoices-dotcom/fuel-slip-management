import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const reportName = process.argv[2];
// WHY: a caller can pass one directory or a list of files. The schema tests use Vitest in the
// same test folder, and the Node runner would load that file and fail on the Vitest import.
const targets = process.argv.slice(3);

if (reportName === undefined || targets.length === 0) {
  console.error('Usage: run-node-tests.mjs <report-name> <test-path> [more paths]');
  process.exit(1);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const resultsDir = resolve(repoRoot, 'test-results');

// WHY: CI keeps the JUnit file for seven days. The spec reporter still prints to the terminal,
// so a local run looks the same and the artifact has a report when a test fails.
mkdirSync(resultsDir, { recursive: true });

const child = spawnSync(
  process.execPath,
  [
    '--test',
    '--test-reporter=spec',
    '--test-reporter=junit',
    '--test-reporter-destination=stdout',
    `--test-reporter-destination=${resolve(resultsDir, `${reportName}.xml`)}`,
    ...targets,
  ],
  { stdio: 'inherit' },
);

if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}

process.exit(child.status ?? 1);
