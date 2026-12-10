export class SeedRefusedError extends Error {
  /**
   * WHY: both seed commands must stop on a production process before they open a connection.
   * A shared error type lets the scripts exit with one sentence and lets a test recognise it
   * without matching a database failure.
   */
  constructor() {
    super('Refusing to seed because NODE_ENV is production.');
    this.name = 'SeedRefusedError';
  }
}

export class SeedExistsError extends Error {
  /**
   * WHY: running a seed twice would add another few hundred or another 500,000 slips.
   * The message tells the developer to leave the rows, and it does not quote the INSERT,
   * because that statement contains the password hash.
   */
  constructor(message: string) {
    super(message);
    this.name = 'SeedExistsError';
  }
}

export class SeedArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedArgumentError';
  }
}

export class SeedConfigError extends Error {
  /**
   * WHY: the script cannot guess which database to fill. The message names the variable
   * and not its value, because the value contains the database password.
   */
  constructor() {
    super('DATABASE_URL is missing. Copy .env.example to .env.');
    this.name = 'SeedConfigError';
  }
}

/**
 * WHY: production data is real driver history. A seed that inserts hundreds of thousands
 * of fake slips there would mix them into finance totals, and deleting them afterwards
 * is the hard delete this system does not do. The check is the exact string 'production'
 * so a development or test process still runs.
 */
export function assertSeedAllowed(nodeEnv: string | undefined): void {
  if (nodeEnv === 'production') {
    throw new SeedRefusedError();
  }
}

/**
 * WHY: a Postgres error often repeats the statement, and the user insert carries the
 * password hash. Callers print this text instead of error.message. Known seed errors
 * have no secrets in their own messages, so those are shown in full.
 */
export function seedFailureText(error: unknown): string {
  if (
    error instanceof SeedRefusedError ||
    error instanceof SeedExistsError ||
    error instanceof SeedArgumentError ||
    error instanceof SeedConfigError
  ) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return `Seed failed (${code}).`;
    }
  }
  return 'Seed failed.';
}
