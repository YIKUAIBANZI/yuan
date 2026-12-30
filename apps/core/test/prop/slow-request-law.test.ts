import { expect, it } from 'vitest';
import { preload, runAgain } from './run-again.ts';

// 机器忙的样子：每个请求发出去之前先耽搁一阵；耽搁当中被取消的，对面就永远收不到。
const busy = (ms: number) => preload(`const real = globalThis.fetch;
globalThis.fetch = async (input, init) => { await new Promise((r) => setTimeout(r, ${ms})); return real(input, init); };`);

it('请求发出前耽搁到两百毫秒，超时用例记到的请求次数还是重试档数', async () => {
  // 耽搁越久越难过，取大的这一档就盖住了下面的；再大，加上机器本身的慢就顶到 500 毫秒了。
  const out = await runAgain(['apps/core/test/m5-faults.test.ts', '-t', 'F10 超时'], { NODE_OPTIONS: busy(200) });
  expect(out).toMatch(/Tests\s+1 passed/);
}, 30_000);
