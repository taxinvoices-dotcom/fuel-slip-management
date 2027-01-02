import { z } from 'zod';

const emptyAsUndefined = (value: unknown) => (value === '' ? undefined : value);

/**
 * WHY: process.env is a bag of strings, and a missing or short secret must stop the process
 * before a driver can upload. Parsing once at startup turns that into a typed value.
 * Unknown variables are ignored because the operating system and Docker add their own.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z
    .string()
    .min(1)
    .refine((value) => value.startsWith('postgres://') || value.startsWith('postgresql://'), {
      message: 'must be a postgres URL',
    }),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(5_000),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  SESSION_SECRET: z.string().min(32),
  TOTP_ENCRYPTION_KEY: z.string().refine((value) => Buffer.from(value, 'base64').length === 32, {
    message: 'must be 32 bytes of base64',
  }),
  APP_ORIGIN: z.string().url(),
  S3_ENDPOINT: z.string().url(),
  S3_PUBLIC_ENDPOINT: z.preprocess(emptyAsUndefined, z.string().url().optional()),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  EMAIL_PROVIDER: z.enum(['smtp', 'resend', 'ses']).default('smtp'),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  SMTP_USER: z.preprocess(emptyAsUndefined, z.string().optional()),
  SMTP_PASSWORD: z.preprocess(emptyAsUndefined, z.string().optional()),
  SMTP_FROM: z.string().min(1),
  RESEND_API_KEY: z.preprocess(emptyAsUndefined, z.string().optional()),
  SENTRY_DSN: z.preprocess(emptyAsUndefined, z.string().url().optional()),
  METRICS_TOKEN: z.preprocess(emptyAsUndefined, z.string().min(16).optional()),
  WEEK_STARTS_ON: z.coerce.number().int().min(0).max(6).default(1),
  RETENTION_YEARS: z.coerce.number().int().min(1).max(100).default(5),
  TZ: z.string().min(1).default('Africa/Johannesburg'),
  DRIVER_SESSION_IDLE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(12 * 60 * 60 * 1000),
  DRIVER_SESSION_ABSOLUTE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(7 * 24 * 60 * 60 * 1000),
  STAFF_SESSION_IDLE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 60 * 1000),
  STAFF_SESSION_ABSOLUTE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(8 * 60 * 60 * 1000),
  LOG_LEVEL: z.preprocess(emptyAsUndefined, z.enum(['debug', 'info', 'warn', 'error']).optional()),
});

export type AppConfig = Readonly<{
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  port: number;
  databaseUrl: string;
  dbPoolMax: number;
  dbStatementTimeoutMs: number;
  dbConnectionTimeoutMs: number;
  sessionSecret: string;
  totpEncryptionKey: string;
  appOrigin: string;
  s3: Readonly<{
    endpoint: string;
    publicEndpoint: string;
    region: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
  }>;
  email: Readonly<{
    provider: 'smtp' | 'resend' | 'ses';
    smtpHost: string;
    smtpPort: number;
    smtpUser?: string;
    smtpPassword?: string;
    from: string;
    resendApiKey?: string;
  }>;
  sentryDsn?: string;
  metricsToken?: string;
  weekStartsOn: number;
  retentionYears: number;
  timeZone: string;
  session: Readonly<{
    cookieName: string;
    secureCookie: boolean;
    driverIdleMs: number;
    driverAbsoluteMs: number;
    staffIdleMs: number;
    staffAbsoluteMs: number;
  }>;
}>;

export class EnvError extends Error {
  readonly names: readonly string[];

  constructor(names: readonly string[]) {
    super(`Invalid environment: ${names.join(', ')}`);
    this.name = 'EnvError';
    this.names = names;
  }
}

/**
 * WHY: Zod's own error text can include the rejected value. A short secret or a database
 * password must never be printed. Only the variable names are returned.
 */
export function invalidEnvNames(error: z.ZodError): string[] {
  const names = error.issues.map((issue) => {
    const key = issue.path[0];
    return typeof key === 'string' ? key : 'environment';
  });
  return [...new Set(names)];
}

export function parseEnv(source: NodeJS.ProcessEnv): AppConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    throw new EnvError(invalidEnvNames(parsed.error));
  }

  const value = parsed.data;
  return Object.freeze({
    nodeEnv: value.NODE_ENV,
    // WHY: a load run writes one line per request, and that stdout pipe sits on the same
    // cores as the handler. warn keeps slow-query and error lines, and drops the access log.
    // An unset value keeps debug outside production so a laptop still sees each request.
    logLevel: value.LOG_LEVEL ?? (value.NODE_ENV === 'production' ? 'info' : 'debug'),
    port: value.PORT,
    databaseUrl: value.DATABASE_URL,
    dbPoolMax: value.DB_POOL_MAX,
    dbStatementTimeoutMs: value.DB_STATEMENT_TIMEOUT_MS,
    dbConnectionTimeoutMs: value.DB_CONNECTION_TIMEOUT_MS,
    sessionSecret: value.SESSION_SECRET,
    totpEncryptionKey: value.TOTP_ENCRYPTION_KEY,
    appOrigin: value.APP_ORIGIN,
    s3: Object.freeze({
      endpoint: value.S3_ENDPOINT,
      publicEndpoint: value.S3_PUBLIC_ENDPOINT ?? value.S3_ENDPOINT,
      region: value.S3_REGION,
      bucket: value.S3_BUCKET,
      accessKey: value.S3_ACCESS_KEY,
      secretKey: value.S3_SECRET_KEY,
    }),
    email: Object.freeze({
      provider: value.EMAIL_PROVIDER,
      smtpHost: value.SMTP_HOST,
      smtpPort: value.SMTP_PORT,
      smtpUser: value.SMTP_USER,
      smtpPassword: value.SMTP_PASSWORD,
      from: value.SMTP_FROM,
      resendApiKey: value.RESEND_API_KEY,
    }),
    sentryDsn: value.SENTRY_DSN,
    metricsToken: value.METRICS_TOKEN,
    weekStartsOn: value.WEEK_STARTS_ON,
    retentionYears: value.RETENTION_YEARS,
    timeZone: value.TZ,
    session: Object.freeze({
      cookieName: value.NODE_ENV === 'production' ? '__Host-fsid' : 'fsid',
      secureCookie: value.NODE_ENV === 'production',
      driverIdleMs: value.DRIVER_SESSION_IDLE_MS,
      driverAbsoluteMs: value.DRIVER_SESSION_ABSOLUTE_MS,
      staffIdleMs: value.STAFF_SESSION_IDLE_MS,
      staffAbsoluteMs: value.STAFF_SESSION_ABSOLUTE_MS,
    }),
  });
}

/**
 * WHY: the server must refuse to listen when configuration is wrong. Exiting here is safer
 * than failing on the first upload, and the message names the variables without their values.
 */
export function loadEnvOrExit(source: NodeJS.ProcessEnv = process.env): AppConfig {
  try {
    return parseEnv(source);
  } catch (error) {
    if (error instanceof EnvError) {
      console.error(error.message);
      process.exit(1);
    }
    console.error('Invalid environment');
    process.exit(1);
  }
}
