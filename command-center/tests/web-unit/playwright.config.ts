// Pure TypeScript functions of web/src tested with the Playwright runner (no browser, no stack, no new dependency).
// Run: npx playwright test -c tests/web-unit/playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({ testDir: '.', testMatch: '*.spec.ts', retries: 0, reporter: [['list']], outputDir: '../../artifacts/web-unit' });
