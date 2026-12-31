import { defineConfig } from 'vitest/config';
import { SLOW } from './apps/core/test/slow.ts';

// 核实器和工人注入的 Git 署名只属于外层任务；单测自行设置身份，不能被继承的名字、邮箱或日期覆盖。
for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER)_/.test(key)) Reflect.deleteProperty(process.env, key);

// 第27条①：TMPDIR 是工人的票目录时，就是在工人沙盒里跑，票目录只能落在它下面。
const tmpdir = process.env.TMPDIR?.replace(/\/$/, '');
const inWorker = tmpdir !== undefined && /^(\/private)?\/tmp\/yuan-[-a-z0-9_]+$/.test(tmpdir);

export default defineConfig({
  test: {
    ...(inWorker && { env: { YUAN_TEST_TICKET_TMP_ROOT: tmpdir } }),
    include: ['apps/*/test/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    globalSetup: ['apps/core/test/tmp-root.ts'],
    setupFiles: ['apps/core/test/patient-waits.ts', 'apps/core/test/localhost.ts'],
    expect: { poll: { timeout: 15_000 * SLOW } },
    // 整套并行跑时机器负载高，默认 5 秒会随机超时。GitHub 的机器慢好几倍，本机十来秒的在那边量到过 82 秒。
    testTimeout: process.env.CI ? 180_000 : 30_000 * SLOW,
    hookTimeout: process.env.CI ? 180_000 : 30_000 * SLOW,
    // 和浏览器测试一样：GitHub 的机器慢，重跑一次，真坏的两次都红。本机不重跑，抖了当场看见。
    retry: process.env.CI ? 1 : 0,
  },
});
