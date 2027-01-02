import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  containsProdWord,
  decimalAmount,
  johannesburgDate,
  loadDriverEmail,
  loadFinanceEmail,
  loadTargetRefusal,
} from './load-plan.ts';
import { totpCode } from './load-totp.ts';

describe('load target guard', () => {
  it('refuses a URL that contains prod or production', () => {
    assert.equal(containsProdWord('https://prod.example.com'), true);
    assert.equal(containsProdWord('https://fuel.production.example'), true);
    assert.equal(
      loadTargetRefusal({
        nodeEnv: 'development',
        baseUrl: 'https://staging.example.com',
      }),
      undefined,
    );
    assert.match(
      loadTargetRefusal({
        nodeEnv: 'development',
        baseUrl: 'https://api.prod.example.com',
      }) ?? '',
      /prod or production/,
    );
  });

  it('refuses NODE_ENV production and a production database URL', () => {
    assert.match(
      loadTargetRefusal({
        nodeEnv: 'production',
        baseUrl: 'http://localhost:3000',
      }) ?? '',
      /NODE_ENV is production/,
    );
    assert.match(
      loadTargetRefusal({
        nodeEnv: 'development',
        baseUrl: 'http://localhost:3000',
        databaseUrl: 'postgresql://fsms:secret@db.production.internal:5432/fsms',
      }) ?? '',
      /database URL contains prod/,
    );
  });
});

describe('load amounts and dates', () => {
  it('pads a numeric amount to two decimal places without a float', () => {
    assert.equal(decimalAmount('150.5'), '150.50');
    assert.equal(decimalAmount('150'), '150.00');
    assert.equal(decimalAmount('150.50'), '150.50');
  });

  it('names Johannesburg calendar days from a UTC instant', () => {
    assert.equal(johannesburgDate(new Date('2026-12-31T22:30:00.000Z')), '2027-01-01');
    assert.equal(johannesburgDate(new Date('2026-12-31T21:30:00.000Z')), '2026-12-31');
  });

  it('builds stable load-test emails', () => {
    assert.equal(loadFinanceEmail(1), 'load-finance-001@example.com');
    assert.equal(loadDriverEmail(20), 'load-driver-20@example.com');
  });
});

describe('load vacuum', () => {
  it('vacuums fuel_slips and does not delete the performance set', async () => {
    const { readFileSync } = await import('node:fs');
    const setup = readFileSync(new URL('./load-setup.ts', import.meta.url), 'utf8');
    const seed = readFileSync(new URL('./seed-perf.ts', import.meta.url), 'utf8');
    // WHY: ANALYZE leaves the visibility map empty. The load run has to vacuum, and that
    // vacuum must not be a DELETE of the 500,000-slip set.
    assert.match(setup, /VACUUM \(ANALYZE\) fuel_slips/);
    assert.match(seed, /VACUUM \(ANALYZE\)/);
    assert.equal(setup.includes('DELETE FROM fuel_slips'), false);
    assert.equal(seed.includes('DELETE FROM fuel_slips'), false);
  });
});

describe('k6 result writes', () => {
  it('opens the results directory to the k6 image user before k6 starts', async () => {
    const { readFileSync } = await import('node:fs');
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const load = readFileSync(new URL('../.github/workflows/load.yml', import.meta.url), 'utf8');
    const chmod = 'chmod -R a+rwX tests/load/results';
    // WHY: grafana/k6 runs as user k6. A runner-owned directory with mode 755 makes
    // --console-output exit 255, and the upload smoke never starts.
    assert.equal(ci.includes(chmod), true);
    assert.equal(load.includes(chmod), true);
    assert.equal(ci.indexOf(chmod) < ci.indexOf('grafana/k6:0.57.0'), true);
    assert.equal(load.indexOf(chmod) < load.indexOf('grafana/k6:0.57.0'), true);
  });
});

describe('load totp', () => {
  it('matches the RFC 6238 SHA-1 test vector truncated to 6 digits', () => {
    // WHY: the RFC secret is the ASCII string 12345678901234567890, written here as base32.
    // At 59 seconds the 8-digit code is 94287082, so the last 6 digits are 287082.
    assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000), '287082');
  });
});
