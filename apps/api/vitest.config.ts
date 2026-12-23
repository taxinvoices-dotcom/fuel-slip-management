import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // WHY: these files start a Postgres container. The Node test runner also scans this
    // folder, so only these files are handed to Vitest and the container is not started twice.
    include: [
      'test/schema.test.ts',
      'test/db.test.ts',
      'test/seed.test.ts',
      'test/session.test.ts',
      'test/auth.test.ts',
      'test/mfa.test.ts',
      'test/authz.test.ts',
      'test/admin.test.ts',
      'test/slips.test.ts',
      'test/worker.test.ts',
      'test/totals.test.ts',
      'test/credit.test.ts',
      'test/review.test.ts',
      'test/audit.test.ts',
    ],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
