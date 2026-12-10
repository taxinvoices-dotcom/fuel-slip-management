import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // WHY: the schema file starts a Postgres container. The Node test runner also scans this
    // folder, so only this file is handed to Vitest and the container is not started twice.
    include: ['test/schema.test.ts'],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
