/**
 * WHY: a load run that points at production would write fake slips into the live ledger.
 * The check looks at the address text and NODE_ENV. The refusal never repeats a database
 * URL, because that URL contains the password.
 */
export function loadTargetRefusal(input: {
  nodeEnv: string | undefined;
  baseUrl: string;
  databaseUrl?: string;
}): string | undefined {
  if (input.nodeEnv === 'production') {
    return 'Refusing to run the load test because NODE_ENV is production.';
  }
  if (containsProdWord(input.baseUrl)) {
    return 'Refusing to run the load test because the URL contains prod or production.';
  }
  if (input.databaseUrl !== undefined && containsProdWord(input.databaseUrl)) {
    return 'Refusing to run the load test because the database URL contains prod or production.';
  }
  return undefined;
}

/**
 * WHY: the spec refuses a URL that contains the word prod or production. A case-insensitive
 * search catches Production and PROD. The message stays generic so a mistyped host is not
 * echoed back with a password that was pasted into the wrong variable.
 */
export function containsProdWord(value: string): boolean {
  return /prod/i.test(value);
}

/**
 * WHY: totals are asked for a Johannesburg calendar day. The laptop clock may be UTC, and
 * using that date after 22:00 UTC would ask for yesterday's total.
 */
export function johannesburgDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * WHY: Postgres numeric text can drop a trailing zero, and the search endpoint wants a
 * money string. The digits are copied as text so a value such as 150.5 becomes 150.50
 * without passing through a JavaScript float.
 */
export function decimalAmount(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match || match[1] === undefined) {
    throw new Error('A load-test amount must be a positive decimal with at most two places.');
  }
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return `${match[1]}.${fraction}`;
}

export const LOAD_FINANCE_COUNT = 200;
export const LOAD_DRIVER_COUNT = 20;
export const LOAD_AMOUNT_COUNT = 20;

export function loadFinanceEmail(index: number): string {
  return `load-finance-${index.toString().padStart(3, '0')}@example.com`;
}

export function loadDriverEmail(index: number): string {
  return `load-driver-${index.toString().padStart(2, '0')}@example.com`;
}
