import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultStatePath = resolve(dirname(fileURLToPath(import.meta.url)), '.containers.json');

// WHY: Stryker copies the repo into a sandbox and may skip the ignored state file.
// An absolute path outside that copy lets every mutant reuse the containers started once.
export const CONTAINERS_STATE_PATH = process.env.FSMS_CONTAINERS_STATE ?? defaultStatePath;

export type ContainersState = {
  postgresUrl: string;
  minioEndpoint: string;
  minioAccessKey: string;
  minioSecretKey: string;
  owner: 'script' | 'vitest';
};

/**
 * WHY: every test file reads the same Postgres and MinIO addresses. Starting a second pair
 * would ignore the "once per run" rule and make a shuffled suite depend on leftover ports.
 */
export function readContainersState(): ContainersState {
  if (!existsSync(CONTAINERS_STATE_PATH)) {
    throw new Error(
      'Test containers are not running. Start them with the API test script or Vitest global setup.',
    );
  }
  const parsed = JSON.parse(readFileSync(CONTAINERS_STATE_PATH, 'utf8')) as ContainersState;
  if (
    typeof parsed.postgresUrl !== 'string' ||
    typeof parsed.minioEndpoint !== 'string' ||
    typeof parsed.minioAccessKey !== 'string' ||
    typeof parsed.minioSecretKey !== 'string'
  ) {
    throw new Error('The test container state file is missing a required address.');
  }
  return parsed;
}

export function containersAreRunning(): boolean {
  return existsSync(CONTAINERS_STATE_PATH);
}
