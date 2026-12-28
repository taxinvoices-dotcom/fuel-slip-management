import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // WHY: coverage instruments every file, and a finance screen can take longer than the
    // default five seconds on this machine. The wait is still bounded, so a hung test fails.
    testTimeout: 15_000,
    reporters: ['default', 'junit'],
    outputFile: {
      junit: '../../test-results/web.xml',
    },
    // WHY: a failed test is a failure. A retry would hide a race and let CI pass on the second try.
    retry: 0,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/web',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/test-setup.ts', 'src/main.tsx'],
    },
  },
});
