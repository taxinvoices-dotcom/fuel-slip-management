import { defineConfig, devices } from '@playwright/test';

/**
 * WHY: the three projects match the phones and the laptop the journeys name. Trace,
 * screenshot, and video stay only when a test fails, so a green run does not fill the disk.
 */
export default defineConfig({
  testDir: './e2e',
  // WHY: a Linux container writing traces onto the Windows project folder can hit a
  // locked file. The container run points this at a volume that is not that folder.
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR || 'test-results',
  // WHY: every test creates users through the one seed admin. That admin can accept only
  // one authenticator code per half minute, so the files run one at a time.
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 180_000,
  expect: {
    // WHY: a lazy page on this disk can take longer than fifteen seconds to draw. The
    // journeys still fail when the screen never appears.
    timeout: 30_000,
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.02,
      animations: 'disabled',
    },
  },
  use: {
    baseURL: 'http://localhost:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  globalSetup: './e2e/global-setup.ts',
  projects: [
    {
      name: 'android',
      use: { ...devices['Pixel 7'] },
    },
    {
      name: 'iphone',
      use: { ...devices['iPhone 14'] },
    },
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
  ],
});
