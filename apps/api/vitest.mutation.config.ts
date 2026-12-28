import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const apiRoot = dirname(fileURLToPath(import.meta.url));

// WHY: Stryker only mutates money, totals, credit, and the password policy. The runner
// loads the tests that cover those files, including the shared money tests.
// The sandbox root is the repository, so this config pins Vitest to the API folder.
export default defineConfig({
  root: apiRoot,
  test: {
    include: [
      '../../packages/shared/src/money.test.ts',
      'test/password.test.ts',
      'test/range.test.ts',
      'test/totals.test.ts',
      'test/totals-guards.test.ts',
      'test/credit.test.ts',
      'test/credit-http-errors.test.ts',
      'test/credit-account.test.ts',
      'test/credit-guards.test.ts',
      'test/clock.test.ts',
      'test/factories.test.ts',
    ],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    retry: 0,
    globalSetup: ['./test/global-setup.ts'],
  },
});
