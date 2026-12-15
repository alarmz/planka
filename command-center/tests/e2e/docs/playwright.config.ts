// Screenshot generator for docs/USER-GUIDE.md. Not an acceptance suite: no case ids, no evidence, never selected by run-suite.
// Run: see the header of user-guide.shots.ts.
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.shots.ts',
  outputDir: process.env.GUIDE_RUN_DIR ?? '../../../artifacts/e2e/user-guide',
  retries: 0,
  workers: 1,
  timeout: 600_000,
  expect: { timeout: 30_000 },
  globalSetup: '../support/global-setup.ts',
  reporter: [['list']],
  use: {
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
});
