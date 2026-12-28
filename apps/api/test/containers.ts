import { randomBytes } from 'node:crypto';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate.ts';
import { readContainersState } from './containers-state.ts';

const TEMPLATE_DATABASE = 'fsms_template';

export type TestPostgres = {
  getConnectionUri: () => string;
  stop: () => Promise<void>;
};

export type TestMinio = {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  stop: () => Promise<void>;
};

/**
 * WHY: a database name is written into CREATE DATABASE, which cannot take a bind parameter.
 * Hex from randomBytes cannot contain a quote, so the identifier stays inside the quotes.
 */
function freshDatabaseName(): string {
  return `t${randomBytes(8).toString('hex')}`;
}

function quoteIdent(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error('Refusing to use a database name that is not a plain identifier.');
  }
  return `"${name}"`;
}

function uriForDatabase(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

function adminUrl(): string {
  return uriForDatabase(readContainersState().postgresUrl, 'postgres');
}

async function withAdmin<T>(run: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: adminUrl() });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

async function databaseExists(pool: Pool, name: string): Promise<boolean> {
  const result = await pool.query<{ exists: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists',
    [name],
  );
  return result.rows[0]?.exists === true;
}

/**
 * WHY: CREATE DATABASE TEMPLATE fails while anyone is connected to the template. Terminating
 * those sessions is safe here because the template is only a source for copies.
 */
async function dropDatabase(pool: Pool, name: string): Promise<void> {
  await pool.query(
    `SELECT pg_terminate_backend(pid)
     FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [name],
  );
  await pool.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)}`);
}

async function templateIsReady(): Promise<boolean> {
  const exists = await withAdmin((pool) => databaseExists(pool, TEMPLATE_DATABASE));
  if (!exists) {
    return false;
  }
  const pool = new Pool({
    connectionString: uriForDatabase(readContainersState().postgresUrl, TEMPLATE_DATABASE),
  });
  try {
    const result = await pool.query<{ name: string | null }>(
      `SELECT to_regclass('public.pgmigrations')::text AS name`,
    );
    return result.rows[0]?.name === 'pgmigrations';
  } finally {
    await pool.end();
  }
}

async function createTemplate(): Promise<void> {
  if (await templateIsReady()) {
    return;
  }
  await withAdmin(async (pool) => {
    await dropDatabase(pool, TEMPLATE_DATABASE);
    await pool.query(`CREATE DATABASE ${quoteIdent(TEMPLATE_DATABASE)}`);
  });
  const templateUrl = uriForDatabase(readContainersState().postgresUrl, TEMPLATE_DATABASE);
  try {
    await runMigrations(templateUrl, 'up');
  } catch (error) {
    // WHY: a half-migrated template must not be copied. The next file would see the
    // database name and skip migrations, then fail on a missing table.
    await withAdmin(async (pool) => {
      await dropDatabase(pool, TEMPLATE_DATABASE);
    });
    throw error;
  }
}

/**
 * WHY: the schema test migrates down, and that step drops the cluster roles. Those roles
 * still own objects in the template, so the template has to leave before the down step.
 * The next file copies a template again, so this rebuild happens when the schema file ends.
 */
export async function rebuildTemplateDatabase(): Promise<void> {
  await withAdmin(async (pool) => {
    await dropDatabase(pool, TEMPLATE_DATABASE);
  });
  await createTemplate();
}

async function openDatabase(migrateFromTemplate: boolean): Promise<TestPostgres> {
  const name = freshDatabaseName();
  if (migrateFromTemplate) {
    await createTemplate();
    await withAdmin(async (pool) => {
      await pool.query(
        `CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(TEMPLATE_DATABASE)}`,
      );
    });
  } else {
    await withAdmin(async (pool) => {
      await dropDatabase(pool, TEMPLATE_DATABASE);
      await pool.query(`CREATE DATABASE ${quoteIdent(name)}`);
    });
  }
  const uri = uriForDatabase(readContainersState().postgresUrl, name);
  return {
    getConnectionUri: () => uri,
    stop: async () => {
      await withAdmin(async (pool) => {
        await dropDatabase(pool, name);
      });
      if (!migrateFromTemplate) {
        await rebuildTemplateDatabase();
      }
    },
  };
}

/**
 * WHY: each file gets a copy of the migrated template, so one file cannot see another
 * file's rows. Copying the template takes milliseconds. Running every migration again
 * would make the shuffled suite slow and hide an order dependency behind leftover data.
 */
export async function startPostgres(): Promise<TestPostgres> {
  return openDatabase(true);
}

/**
 * WHY: the schema test has to start from an empty database and then migrate down. A
 * template copy would already contain the tables that test is there to create.
 */
export async function startEmptyPostgres(): Promise<TestPostgres> {
  return openDatabase(false);
}

/**
 * WHY: MinIO starts once for the run. Stopping it from a test file would pull storage
 * out from under the next file. The no-op stop keeps the old afterAll shape.
 */
export async function startMinio(): Promise<TestMinio> {
  const state = readContainersState();
  return {
    endpoint: state.minioEndpoint,
    accessKey: state.minioAccessKey,
    secretKey: state.minioSecretKey,
    stop: async () => undefined,
  };
}

/**
 * WHY: a shared MinIO keeps the bucket from the previous file. Creating it again must
 * succeed, or the second photo test would fail on a bucket the first file already made.
 */
export async function ensurePhotoBucket(bucket: string): Promise<void> {
  const minio = await startMinio();
  const s3 = new S3Client({
    region: 'af-south-1',
    endpoint: minio.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: minio.accessKey, secretAccessKey: minio.secretKey },
  });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  } finally {
    s3.destroy();
  }
}
