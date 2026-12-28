import { containersAreRunning } from './containers-state.ts';
import {
  startSharedContainers,
  stopSharedContainers,
  type StartedSharedContainers,
} from './containers-runtime.ts';

let started: StartedSharedContainers | undefined;

/**
 * WHY: `vitest run` on one file still needs Postgres and MinIO. The API test script starts
 * them first, and this setup reuses that pair. A lone Vitest run starts its own pair and
 * stops it when the run ends.
 */
export default async function setup(): Promise<() => Promise<void>> {
  if (containersAreRunning()) {
    return async () => undefined;
  }
  started = await startSharedContainers('vitest');
  return async () => {
    if (started) {
      await stopSharedContainers(started);
      started = undefined;
    }
  };
}
