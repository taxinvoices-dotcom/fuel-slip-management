import { writeFileSync, unlinkSync } from 'node:fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { CONTAINERS_STATE_PATH, type ContainersState } from './containers-state.ts';

const MINIO_KEY = 'local:qrEicnb6csfWU2/HnWfIRCz3g0mGGXWqbrG5ONZyHig=';
const MINIO_ACCESS_KEY = 'fsms';
const MINIO_SECRET_KEY = 'fsms_dev_secret';

export type StartedSharedContainers = {
  postgres: StartedPostgreSqlContainer;
  minio: StartedTestContainer;
  state: ContainersState;
};

/**
 * WHY: PostgreSQL 16 and MinIO start once for the whole run. A container per file made
 * the suite wait on Docker for every file, and a leftover container from a crashed file
 * could keep a port the next file needed.
 */
export async function startSharedContainers(
  owner: ContainersState['owner'],
): Promise<StartedSharedContainers> {
  const postgres = await new PostgreSqlContainer('postgres:16')
    .withCommand(['postgres', '-c', 'shared_preload_libraries=pg_stat_statements'])
    .start();
  const minio = await new GenericContainer('pgsty/silo:latest')
    .withExposedPorts(9000)
    .withEnvironment({
      MINIO_ROOT_USER: MINIO_ACCESS_KEY,
      MINIO_ROOT_PASSWORD: MINIO_SECRET_KEY,
      MINIO_KMS_SECRET_KEY: MINIO_KEY,
    })
    .withCommand(['server', '/data'])
    .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start();
  const state: ContainersState = {
    postgresUrl: postgres.getConnectionUri(),
    minioEndpoint: `http://${minio.getHost()}:${minio.getMappedPort(9000)}`,
    minioAccessKey: MINIO_ACCESS_KEY,
    minioSecretKey: MINIO_SECRET_KEY,
    owner,
  };
  writeFileSync(CONTAINERS_STATE_PATH, `${JSON.stringify(state)}\n`, 'utf8');
  return { postgres, minio, state };
}

/**
 * WHY: the state file is removed even when stop throws, so the next run does not reuse
 * addresses of containers that are already gone.
 */
export async function stopSharedContainers(started: StartedSharedContainers): Promise<void> {
  try {
    await started.minio.stop();
  } finally {
    try {
      await started.postgres.stop();
    } finally {
      try {
        unlinkSync(CONTAINERS_STATE_PATH);
      } catch {
        // The file may already be gone after a failed start.
      }
    }
  }
}
