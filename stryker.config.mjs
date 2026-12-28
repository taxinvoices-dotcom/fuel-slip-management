// WHY: mutation testing is limited to the money, totals, credit, and password rules.
// A mutant that survives there can change a balance or accept a weak password while
// the line coverage still looks complete. The break score is 80.
export default {
  packageManager: 'npm',
  testRunner: 'vitest',
  vitest: {
    configFile: 'apps/api/vitest.mutation.config.ts',
    // WHY: the mutation suite lives in apps/api and the money tests live in packages/shared.
    // Vitest's related filter does not see that cross-package import, so it finds no tests.
    related: false,
  },
  mutate: [
    'packages/shared/src/money.ts',
    'apps/api/src/modules/totals/**/*.ts',
    'apps/api/src/modules/credit/**/*.ts',
    'apps/api/src/modules/auth/password.ts',
  ],
  reporters: ['clear-text', 'progress', 'json'],
  jsonReporter: {
    fileName: 'reports/mutation/mutation.json',
  },
  coverageAnalysis: 'perTest',
  thresholds: {
    high: 80,
    low: 80,
    break: 80,
  },
  // WHY: a mutant that hangs a query must fail quickly. Three minutes per mutant made the
  // run last most of a day, and a real regression would still be caught by the normal suite.
  timeoutMS: 15_000,
  timeoutFactor: 1.5,
  concurrency: 1,
};
