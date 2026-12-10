import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MoneyError, money } from './money.ts';
import { loginRequestSchema, moneyStringSchema } from './schemas.ts';

describe('money', () => {
  it('parses rand into integer cents', () => {
    assert.equal(money.parse('125.50'), 12550n);
    assert.equal(money.parse('10'), 1000n);
    assert.equal(money.parse('10.5'), 1050n);
  });

  it('adds tenths exactly', () => {
    // WHY: this is the case floating point gets wrong. 0.10 + 0.20 must be 0.30.
    const sum = money.add(money.parse('0.10'), money.parse('0.20'));
    assert.equal(sum, money.parse('0.30'));
    assert.equal(money.format(sum), 'R 0.30');
  });

  it('formats a negative result with the sign before the currency', () => {
    const difference = money.subtract(money.parse('1.00'), money.parse('1.50'));
    assert.equal(difference, -50n);
    assert.equal(money.format(difference), '-R 0.50');
  });

  it('compares cents without converting them to numbers', () => {
    assert.equal(money.compare(money.parse('10.00'), money.parse('10.01')), -1);
    assert.equal(money.compare(money.parse('10.00'), money.parse('10.00')), 0);
    assert.equal(money.compare(money.parse('10.02'), money.parse('10.01')), 1);
  });

  it('rejects more than two decimal places, blanks, and thousands separators', () => {
    for (const bad of ['10.555', 'abc', '', '1,000.00', 'R 10.00', '1e2']) {
      assert.throws(() => money.parse(bad), MoneyError);
    }
  });

  it('rejects an amount the database NUMERIC(12,2) column cannot store', () => {
    assert.throws(() => money.parse('10000000000.00'), MoneyError);
    assert.equal(money.parse('9999999999.99'), 999999999999n);
  });
});

describe('request schemas', () => {
  it('accepts a login body and rejects an extra role field', () => {
    assert.deepEqual(
      loginRequestSchema.parse({ email: 'driver@example.com', password: 'secret' }),
      {
        email: 'driver@example.com',
        password: 'secret',
      },
    );
    assert.throws(() =>
      loginRequestSchema.parse({
        email: 'driver@example.com',
        password: 'secret',
        role: 'admin',
      }),
    );
  });

  it('rejects a money string with three decimal places', () => {
    assert.equal(moneyStringSchema.safeParse('10.25').success, true);
    assert.equal(moneyStringSchema.safeParse('10.255').success, false);
  });
});
