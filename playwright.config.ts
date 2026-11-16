import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  use: { baseURL: 'http://localhost:1420', viewport: { width: 800, height: 620 }, trace: 'retain-on-failure' },
  webServer: { command: 'pnpm dev', url: 'http://localhost:1420', reuseExistingServer: false, timeout: 30_000 },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
