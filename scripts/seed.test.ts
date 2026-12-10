import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addMoney } from '../packages/shared/src/money.ts';
import {
  assertSeedAllowed,
  SeedArgumentError,
  SeedRefusedError,
  seedFailureText,
} from './seed-guard.ts';
import {
  buildDevPlan,
  centsToDecimal,
  DEV_PASSWORD,
  formatDevSeedOutput,
  litresFromCents,
} from './seed-plan.ts';
import {
  DEFAULT_PERF_SLIP_COUNT,
  formatPerfSeedOutput,
  parseSlipCount,
  PERF_SLIP_SQL,
  slipCountFromArgv,
} from './seed-perf.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function decimalToCents(amount: string): bigint {
  const [whole, fraction] = amount.split('.');
  if (whole === undefined || fraction === undefined || fraction.length !== 2) {
    throw new Error(`Not a cent amount: ${amount}`);
  }
  return BigInt(whole) * 100n + BigInt(fraction);
}

describe('seed guard', () => {
  it('refuses production and allows every other environment', () => {
    assert.throws(() => assertSeedAllowed('production'), SeedRefusedError);
    assert.doesNotThrow(() => assertSeedAllowed('development'));
    assert.doesNotThrow(() => assertSeedAllowed('test'));
    assert.doesNotThrow(() => assertSeedAllowed(undefined));
  });

  it('hides a database message that quotes the password hash', () => {
    const failure = seedFailureText({
      code: '23505',
      message: 'duplicate key value is $argon2id$secret-hash',
    });
    assert.equal(failure, 'Seed failed (23505).');
    assert.equal(failure.includes('argon2'), false);
    assert.equal(
      seedFailureText(new SeedRefusedError()),
      'Refusing to seed because NODE_ENV is production.',
    );
  });

  it('exits both commands before they connect when NODE_ENV is production', () => {
    for (const fileName of ['seed-dev.ts', 'seed-perf.ts']) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', `scripts/${fileName}`], {
        cwd: repoRoot,
        env: { ...process.env, NODE_ENV: 'production' },
        encoding: 'utf8',
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /NODE_ENV is production/);
      assert.equal(result.stdout.includes(DEV_PASSWORD), false);
      assert.equal(result.stdout.includes('argon2'), false);
    }
  });
});

describe('dev seed plan', () => {
  it('builds the development counts, amounts and login text', () => {
    assert.equal(centsToDecimal(addMoney(10n, 20n)), '0.30');
    assert.equal(centsToDecimal(15_050n), '150.50');
    assert.equal(litresFromCents(15_000n, 2_349n), '6.38');

    const now = new Date('2026-06-15T04:30:00.000Z');
    const plan = buildDevPlan(now);
    const drivers = plan.users.filter((user) => user.role === 'driver');
    const finance = plan.users.filter((user) => user.role === 'finance');
    assert.equal(plan.users.filter((user) => user.role === 'admin').length, 1);
    assert.equal(finance.length, 2);
    assert.equal(drivers.length, 12);
    assert.equal(plan.vehicles.length, 10);
    assert.equal(plan.vehicles[0]?.registration, 'CA 123-456');
    assert.equal(plan.slips.length, 300);
    assert.equal(plan.credits.length, 3);
    assert.equal(plan.credits.filter((credit) => credit.type === 'balance').length, 1);
    assert.equal(plan.credits.filter((credit) => credit.type === 'top_up').length, 2);
    assert.equal(plan.slips.filter((slip) => slip.status === 'verified').length, 12);
    assert.equal(plan.slips.filter((slip) => slip.status === 'queried').length, 8);
    assert.equal(plan.slips.filter((slip) => slip.fuelType === 'petrol').length, 150);
    assert.equal(plan.slips.filter((slip) => slip.fuelType === 'diesel').length, 150);

    const keys = new Set(plan.slips.map((slip) => slip.photoKey));
    assert.equal(keys.size, 300);
    for (const slip of plan.slips) {
      const cents = decimalToCents(slip.amount);
      assert.equal(cents >= 15_000n && cents <= 150_000n, true);
      assert.equal(slip.photoChecksum.length, 64);
      assert.equal(slip.photoBytes > 0, true);
      assert.equal(slip.slipAt.getTime() <= now.getTime(), true);
      assert.equal(slip.slipAt.getTime() >= now.getTime() - 91 * 24 * 60 * 60 * 1000, true);
    }

    const text = formatDevSeedOutput(
      plan.users.map((user) => ({ email: user.email, role: user.role })),
      plan.password,
    );
    assert.match(text, /admin@dev\.example \(admin\)/);
    assert.match(text, /finance\.one@dev\.example \(finance\)/);
    assert.match(text, /driver01@dev\.example \(driver\)/);
    assert.match(text, /driver12@dev\.example \(driver\)/);
    assert.match(text, new RegExp(`Shared password: ${DEV_PASSWORD}`));
    assert.equal(text.includes('password_hash'), false);
  });
});

describe('performance seed arguments', () => {
  it('defaults to 500000 and accepts one positive count', () => {
    assert.equal(parseSlipCount(undefined), DEFAULT_PERF_SLIP_COUNT);
    assert.equal(DEFAULT_PERF_SLIP_COUNT, 500_000);
    assert.equal(parseSlipCount('2000'), 2000);
    assert.equal(slipCountFromArgv([]), 500_000);
    assert.equal(slipCountFromArgv(['scripts/seed-perf.ts', '2000']), 2000);
    assert.throws(() => parseSlipCount('0'), SeedArgumentError);
    assert.throws(() => parseSlipCount('-1'), SeedArgumentError);
    assert.throws(() => parseSlipCount('10.5'), SeedArgumentError);
    assert.throws(() => parseSlipCount('abc'), SeedArgumentError);
    assert.throws(() => slipCountFromArgv(['2000', '3000']), SeedArgumentError);
    assert.match(PERF_SLIP_SQL, /INSERT INTO fuel_slips/);
    assert.match(PERF_SLIP_SQL, /generate_series/);
    assert.match(PERF_SLIP_SQL, /Africa\/Johannesburg/);
    assert.match(formatPerfSeedOutput(2000), /2000 slips across 200 drivers and 150 vehicles/);
    assert.match(formatPerfSeedOutput(2000), /ANALYZE finished/);
  });
});
