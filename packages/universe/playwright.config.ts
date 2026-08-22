import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/perf',
  testMatch: 'perf.spec.ts',
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: {
    headless: true,
    viewport: { width: 1920, height: 1080 },
  },
});
