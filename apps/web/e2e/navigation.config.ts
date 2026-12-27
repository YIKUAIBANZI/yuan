import { defineConfig } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  testDir: '.',
  testMatch: 'conversation-navigation.browser.ts',
  workers: 1,
  timeout: 90_000,
  outputDir: join(tmpdir(), `yuan-navigation-${process.pid}`),
  use: { baseURL: 'http://127.0.0.1:4179', viewport: { width: 1280, height: 900 }, trace: 'retain-on-failure' },
  webServer: {
    command: 'pnpm exec vite --config vite.navigation.config.ts',
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    url: 'http://127.0.0.1:4179/navigation.html',
    reuseExistingServer: false,
  },
});
