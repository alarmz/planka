// W8 S0 harness. SPEC §9.3: retries 0, video/trace/screenshot always on, zh-TW, Asia/Taipei, 1440x900.
import { defineConfig, devices } from '@playwright/test';

const runDir = process.env.E2E_RUN_DIR ?? 'artifacts/e2e/local';
export default defineConfig({
  testDir: './tests/e2e',
  outputDir: `${runDir}/test-results`,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1, // S0 baseline shares one isolated stack; parallel isolation arrives with per-worker projects (S1)
  timeout: 120_000,
  expect: { timeout: 15_000 },
  globalSetup: './tests/e2e/support/global-setup.ts',
  reporter: [
    ['list'],
    ['./tests/e2e/support/assertion-reporter.ts'],
    ['html', { outputFolder: `${runDir}/html`, open: 'never' }],
    ['junit', { outputFile: `${runDir}/junit.xml` }],
    ['json', { outputFile: `${runDir}/results.json` }],
  ],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:47100',
    locale: 'zh-TW',
    timezoneId: 'Asia/Taipei',
    screenshot: 'on',
    video: { mode: 'on', size: { width: 1440, height: 900 } },
    trace: 'on',
    viewport: { width: 1440, height: 900 },
  },
  projects: [
    { name: 'chromium', testIgnore: '**/negative-control/**', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
    // Separate, explicitly invoked run for B0-003's deliberately failing control. Never part of a normal suite.
    { name: 'negative-control', testMatch: '**/negative-control/**', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } },
  ],
});
