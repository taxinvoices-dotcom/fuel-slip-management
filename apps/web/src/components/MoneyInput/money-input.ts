import { parseMoney } from '@fsms/shared';

const MAX_SLIP_CENTS = 10_000_000n;

export type MoneyTyping = {
  clean: string;
  error?: string;
};

/**
 * WHY: the amount stays a string from the keypad to the API. A comma is the decimal
 * key on some phones, and treating it as a dot keeps one parser. Spaces are thousands
 * separators from the blurred display, so they are removed before the value is stored.
 * A third decimal is refused here so a later Number() cannot round a cent away.
 */
export function readMoneyTyping(raw: string): MoneyTyping {
  const stripped = raw.replaceAll(' ', '').replaceAll(',', '.');
  if (stripped.length === 0) {
    return { clean: '' };
  }
  if (!/^\d*\.?\d*$/.test(stripped) || stripped === '.') {
    return { clean: '', error: 'Enter an amount in rand, for example 1250.50.' };
  }
  const fraction = stripped.split('.')[1];
  if (fraction !== undefined && fraction.length > 2) {
    return { clean: '', error: 'Use at most two decimal places.' };
  }
  return { clean: stripped };
}

/**
 * WHY: zero and anything over R100 000.00 are refused with a sentence a driver can act on.
 * The comparison uses the shared cent parser, so this check cannot drift from the server.
 */
export function moneyInputError(clean: string): string | undefined {
  if (clean.length === 0 || clean.endsWith('.')) {
    return undefined;
  }
  try {
    const cents = parseMoney(clean);
    if (cents === 0n) {
      return 'Enter an amount greater than zero.';
    }
    if (cents > MAX_SLIP_CENTS) {
      return 'Enter an amount of R100 000.00 or less.';
    }
    return undefined;
  } catch {
    return 'Enter an amount in rand, for example 1250.50.';
  }
}

/**
 * WHY: thousands spaces make a large amount readable on a phone. The spaces are display
 * only. The value sent onward stays the clean string, with no space and no float.
 */
export function formatMoneyTyping(clean: string): string {
  if (clean.length === 0) {
    return '';
  }
  const [whole = '', fraction] = clean.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
}
