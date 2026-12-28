import { defineConfig } from 'vitest/config';

// WHY: one workspace run covers the API, the web app, and the shared package. A separate
// command per package would let one suite skip the coverage gate the others enforce.
export default defineConfig({
  test: {
    projects: [
      'apps/api/vitest.config.ts',
      'apps/web/vitest.config.ts',
      'packages/shared/vitest.config.ts',
    ],
  },
});
