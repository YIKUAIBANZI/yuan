import { expect, it } from 'vitest';
import { everyOne } from './kit.ts';
import { preload, runAgain } from './run-again.ts';

// 把测试进程的钟整个拨后若干天：测试里要「将来」的时间不能靠今天是哪天。
const later = (days: number) => preload(`const Real = Date; const shift = ${days} * 86400000;
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } };`);

it('系统时间拨到今后任意一年，日程工具的测试照样过', async () => {
  // 上限是测试里写的 2099 年；近的一档和远的一档。
  const outputs = await Promise.all([45, 25_000].map((days) => runAgain(['apps/core/test/tool-schedule.test.ts'], { NODE_OPTIONS: later(days) })));
  expect(everyOne(outputs, (out) => expect(out).toMatch(/Tests\s+3 passed/))).toBe(2);
}, 30_000);
