import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './apps/web/e2e',
  globalSetup: './apps/core/test/tmp-root.ts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  // GitHub 的机器慢，四百多条里常有一条抢跑：重跑一次，真坏的两次都红，抖的列成 flaky。本机不重跑，抖了当场看见。
  retries: process.env.CI ? 1 : 0,
  use: {
    browserName: 'chromium',
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    launchOptions: { args: ['--host-resolver-rules=MAP yuan.localhost 127.0.0.1', '--no-proxy-server'] },
  },
});
