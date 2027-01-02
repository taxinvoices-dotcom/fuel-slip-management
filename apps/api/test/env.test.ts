import { assert, describe, it } from './node-compat.ts';
import { EnvError, parseEnv } from '../src/config/env.ts';

const validEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://fsms:secret@localhost:5432/fsms',
  SESSION_SECRET: 'dev-only-session-secret-change-me-32chars',
  TOTP_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
  APP_ORIGIN: 'http://localhost:5173',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'af-south-1',
  S3_BUCKET: 'fuel-slips',
  S3_ACCESS_KEY: 'fsms',
  S3_SECRET_KEY: 'fsms_dev_secret',
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'Fuel Slips <slips@localhost>',
  TZ: 'Africa/Johannesburg',
};

describe('parseEnv', () => {
  it('returns a frozen config and applies the week and retention defaults', () => {
    const config = parseEnv(validEnv);
    assert.equal(config.dbPoolMax, 10);
    assert.equal(config.metricsToken, undefined);
    assert.equal(config.weekStartsOn, 1);
    assert.equal(config.retentionYears, 5);
    assert.equal(config.timeZone, 'Africa/Johannesburg');
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.session.cookieName, 'fsid');
    assert.equal(config.session.secureCookie, false);
    assert.equal(config.session.driverIdleMs, 12 * 60 * 60 * 1000);
    assert.equal(config.session.staffIdleMs, 30 * 60 * 1000);
    assert.equal(config.session.staffAbsoluteMs, 8 * 60 * 60 * 1000);
    assert.equal(config.s3.publicEndpoint, 'http://localhost:9000');
    assert.equal(
      parseEnv({ ...validEnv, S3_PUBLIC_ENDPOINT: 'http://127.0.0.1:9000' }).s3.publicEndpoint,
      'http://127.0.0.1:9000',
    );
    assert.equal(Buffer.from(config.totpEncryptionKey, 'base64').length, 32);
    const production = parseEnv({ ...validEnv, NODE_ENV: 'production' });
    assert.equal(production.logLevel, 'info');
    assert.equal(parseEnv({ ...validEnv, LOG_LEVEL: 'warn' }).logLevel, 'warn');
    assert.equal(production.session.cookieName, '__Host-fsid');
    assert.equal(production.session.secureCookie, true);
    assert.throws(() => {
      (config as { port: number }).port = 1;
    });
  });

  it('names a bad variable and does not include the rejected value', () => {
    const secret = 'too-short';
    assert.throws(
      () => parseEnv({ ...validEnv, SESSION_SECRET: secret }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('SESSION_SECRET'));
        assert.equal(error.message.includes(secret), false);
        return true;
      },
    );
  });

  it('names a totp key that is not 32 bytes and does not include the value', () => {
    const key = 'aaaa';
    assert.throws(
      () => parseEnv({ ...validEnv, TOTP_ENCRYPTION_KEY: key }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('TOTP_ENCRYPTION_KEY'));
        assert.equal(error.message.includes(key), false);
        return true;
      },
    );
  });

  it('honours the database pool and its timeouts', () => {
    const config = parseEnv({
      ...validEnv,
      DB_POOL_MAX: '4',
      DB_STATEMENT_TIMEOUT_MS: '30000',
      DB_CONNECTION_TIMEOUT_MS: '15000',
    });
    assert.equal(config.dbPoolMax, 4);
    assert.equal(config.dbStatementTimeoutMs, 30_000);
    assert.equal(config.dbConnectionTimeoutMs, 15_000);
    assert.equal(parseEnv(validEnv).dbStatementTimeoutMs, 5_000);
    assert.equal(parseEnv(validEnv).dbConnectionTimeoutMs, 2_000);
    const rejected = '0';
    assert.throws(
      () => parseEnv({ ...validEnv, DB_POOL_MAX: rejected }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('DB_POOL_MAX'));
        assert.equal(error.message.includes(rejected), false);
        return true;
      },
    );
    const rejectedTimeout = '50';
    assert.throws(
      () => parseEnv({ ...validEnv, DB_CONNECTION_TIMEOUT_MS: rejectedTimeout }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('DB_CONNECTION_TIMEOUT_MS'));
        assert.equal(error.message.includes(rejectedTimeout), false);
        return true;
      },
    );
  });

  it('names a short metrics token and does not include the value', () => {
    const token = 'too-short-token';
    assert.throws(
      () => parseEnv({ ...validEnv, METRICS_TOKEN: token }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('METRICS_TOKEN'));
        assert.equal(error.message.includes(token), false);
        return true;
      },
    );
  });

  it('names a bad log level and does not include the rejected value', () => {
    const level = 'verbose';
    assert.throws(
      () => parseEnv({ ...validEnv, LOG_LEVEL: level }),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('LOG_LEVEL'));
        assert.equal(error.message.includes(level), false);
        return true;
      },
    );
  });

  it('names a missing database URL', () => {
    const { DATABASE_URL: _removed, ...rest } = validEnv;
    assert.throws(
      () => parseEnv(rest),
      (error: unknown) => {
        assert.ok(error instanceof EnvError);
        assert.ok(error.names.includes('DATABASE_URL'));
        return true;
      },
    );
  });
});
