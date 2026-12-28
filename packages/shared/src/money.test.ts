import { describe, expect, it } from 'vitest';
import { MoneyError, money } from './money.ts';
import { loginRequestSchema, moneyStringSchema } from './schemas.ts';

/**
 * WHY: a mutant can keep the throw and still change the error name, code, or message.
 * The caller branches on the code, so the test has to read those fields and not only
 * check that something was thrown.
 */
function expectMoneyError(run: () => unknown, code: MoneyError['code'], message: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MoneyError);
    const moneyError = error as MoneyError;
    expect(moneyError.name).toBe('MoneyError');
    expect(moneyError.code).toBe(code);
    expect(moneyError.message).toBe(message);
    return;
  }
  throw new Error('Expected a MoneyError.');
}

describe('money', () => {
  it('parses rand into integer cents', () => {
    expect(money.parse('125.50')).toBe(12550n);
    expect(money.parse('10')).toBe(1000n);
    expect(money.parse('10.5')).toBe(1050n);
  });

  it('adds tenths exactly', () => {
    // WHY: this is the case floating point gets wrong. 0.10 + 0.20 must be 0.30.
    const sum = money.add(money.parse('0.10'), money.parse('0.20'));
    expect(sum).toBe(money.parse('0.30'));
    expect(money.format(sum)).toBe('R 0.30');
  });

  it('formats a negative result with the sign before the currency', () => {
    const difference = money.subtract(money.parse('1.00'), money.parse('1.50'));
    expect(difference).toBe(-50n);
    expect(money.format(difference)).toBe('-R 0.50');
  });

  it('compares cents without converting them to numbers', () => {
    expect(money.compare(money.parse('10.00'), money.parse('10.01'))).toBe(-1);
    expect(money.compare(money.parse('10.00'), money.parse('10.00'))).toBe(0);
    expect(money.compare(money.parse('10.02'), money.parse('10.01'))).toBe(1);
  });

  it('rejects more than two decimal places, blanks, and thousands separators', () => {
    for (const bad of ['10.555', 'abc', '', '1,000.00', 'R 10.00', '1e2']) {
      expectMoneyError(
        () => money.parse(bad),
        'INVALID_MONEY',
        'Amount must be a decimal string with at most two decimal places.',
      );
    }
  });

  it('rejects an amount the database NUMERIC(12,2) column cannot store', () => {
    expectMoneyError(
      () => money.parse('10000000000.00'),
      'MONEY_OVERFLOW',
      'Amount exceeds NUMERIC(12,2).',
    );
    expect(money.parse('9999999999.99')).toBe(999999999999n);
    expect(money.parse('-9999999999.99')).toBe(-999999999999n);
  });

  it('parses a negative amount and trims surrounding space', () => {
    expect(money.parse('  -1.05  ')).toBe(-105n);
    expect(money.format(0n)).toBe('R 0.00');
  });

  it('rejects a sum or a formatted value past NUMERIC(12,2)', () => {
    const max = money.parse('9999999999.99');
    expectMoneyError(() => money.add(max, 1n), 'MONEY_OVERFLOW', 'Amount exceeds NUMERIC(12,2).');
    expectMoneyError(
      () => money.subtract(-max, 1n),
      'MONEY_OVERFLOW',
      'Amount exceeds NUMERIC(12,2).',
    );
    expectMoneyError(
      () => money.format(max + 1n),
      'MONEY_OVERFLOW',
      'Amount exceeds NUMERIC(12,2).',
    );
    expectMoneyError(
      () => money.parse('10000000000'),
      'MONEY_OVERFLOW',
      'Amount exceeds NUMERIC(12,2).',
    );
    expect(money.format(max)).toBe('R 9999999999.99');
    expect(money.format(-max)).toBe('-R 9999999999.99');
    expect(money.format(0n)).toBe('R 0.00');
  });
});

describe('request schemas', () => {
  it('accepts a login body and rejects an extra role field', () => {
    expect(loginRequestSchema.parse({ email: 'driver@example.com', password: 'secret' })).toEqual({
      email: 'driver@example.com',
      password: 'secret',
    });
    expect(() =>
      loginRequestSchema.parse({
        email: 'driver@example.com',
        password: 'secret',
        role: 'admin',
      }),
    ).toThrow();
  });

  it('rejects a money string with three decimal places', () => {
    expect(moneyStringSchema.safeParse('10.25').success).toBe(true);
    expect(moneyStringSchema.safeParse('10.255').success).toBe(false);
  });
});
