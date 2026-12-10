import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const reportName = process.argv[2];
const target = process.argv[3];

if (reportName === undefined || target === undefined) {
  console.error('Usage: run-node-tests.mjs <report-name> <test-path>');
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
    target,
  ],
  { stdio: 'inherit' },
);

if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}

process.exit(child.status ?? 1);
