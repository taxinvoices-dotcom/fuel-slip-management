import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // WHY: a failed test is a failure. A retry would hide a race and let CI pass on the second try.
    retry: 0,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/shared',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      thresholds: {
        statements: 85,
        branches: 80,
        'src/money.ts': { lines: 100 },
      },
    },
  },
});
