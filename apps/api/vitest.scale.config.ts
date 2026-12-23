import { defineConfig } from 'vitest/config';

// WHY: npm test must not start this file. It needs the scale compose stack, and the
// default Vitest list is the container tests that bring their own database.
export default defineConfig({
  test: {
    include: ['test/concurrency.spec.ts'],
    fileParallelism: false,
    // WHY: a disk stall on this laptop has frozen Docker for about 12 minutes. The upload
    // retry budget is 20 minutes, and the rest of the cases still have to finish inside
    // this limit. A shorter timeout fails the run while the containers are still frozen.
    testTimeout: 1_800_000,
    hookTimeout: 1_800_000,
  },
});
