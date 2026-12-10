/**
 * WHY: JavaScript's Number cannot represent rand exactly. 0.1 + 0.2 is not 0.3, and a fuel total
 * has to match to the cent. Amounts are therefore integer cents, and the value that crosses the
 * network is a decimal string. JSON numbers are floating point as well, so they are not used for money.
 */

/** WHY: NUMERIC(12,2) stores at most 9,999,999,999.99. That is 999,999,999,999 cents. */
const MAX_CENTS = 999_999_999_999n;

const MONEY_PATTERN = /^(?<sign>-)?(?<whole>\d+)(?:\.(?<frac>\d{1,2}))?$/;

export type MoneyCents = bigint;

export class MoneyError extends Error {
  readonly code: 'INVALID_MONEY' | 'MONEY_OVERFLOW';

  constructor(code: 'INVALID_MONEY' | 'MONEY_OVERFLOW', message: string) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

function assertInRange(cents: bigint): void {
  const absolute = cents < 0n ? -cents : cents;
  if (absolute > MAX_CENTS) {
    throw new MoneyError('MONEY_OVERFLOW', 'Amount exceeds NUMERIC(12,2).');
  }
}

/**
 * Parse a decimal string into integer cents.
 * WHY: the digits are read as text and combined with integer maths. Number() and parseFloat()
 * are never used, because those are the operations that drop a cent.
 */
export function parseMoney(input: string): MoneyCents {
  const match = MONEY_PATTERN.exec(input.trim());
  const whole = match?.groups?.['whole'];
  if (!match || whole === undefined) {
    throw new MoneyError(
      'INVALID_MONEY',
      'Amount must be a decimal string with at most two decimal places.',
    );
  }

  // WHY: more than ten digits before the point cannot fit in NUMERIC(12,2), even before the cents are added.
  if (whole.length > 10) {
    throw new MoneyError('MONEY_OVERFLOW', 'Amount exceeds NUMERIC(12,2).');
  }

  const frac = (match.groups?.['frac'] ?? '').padEnd(2, '0');
  const cents = BigInt(whole) * 100n + BigInt(frac);
  const signed = match.groups?.['sign'] === '-' ? -cents : cents;
  assertInRange(signed);
  return signed;
}

/** Format cents as rand for a person to read, for example 12550n becomes "R 125.50". */
export function formatMoney(cents: MoneyCents): string {
  assertInRange(cents);
  const negative = cents < 0n;
  const absolute = negative ? -cents : cents;
  const whole = absolute / 100n;
  const frac = (absolute % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}R ${whole.toString()}.${frac}`;
}

export function addMoney(left: MoneyCents, right: MoneyCents): MoneyCents {
  const sum = left + right;
  assertInRange(sum);
  return sum;
}

export function subtractMoney(left: MoneyCents, right: MoneyCents): MoneyCents {
  const difference = left - right;
  assertInRange(difference);
  return difference;
}

export function compareMoney(left: MoneyCents, right: MoneyCents): -1 | 0 | 1 {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export const money = {
  parse: parseMoney,
  format: formatMoney,
  add: addMoney,
  subtract: subtractMoney,
  compare: compareMoney,
};
