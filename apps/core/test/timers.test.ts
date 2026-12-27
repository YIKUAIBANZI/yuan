import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Timers } from '../src/timers.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('按间隔跑；now 的登记时先跑一拍；stop 之后不再跑', async () => {
  const ran: string[] = [];
  const timers = new Timers(() => {});
  timers.start('a', { everyMs: 1000, run: () => ran.push('a') });
  timers.start('b', { everyMs: 1000, now: true, run: () => ran.push('b') });
  expect(ran).toEqual(['b']);
  await vi.advanceTimersByTimeAsync(1000);
  expect(ran).toEqual(['b', 'a', 'b']);
  timers.stop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(ran).toHaveLength(3);
});

it('一拍出错（当场抛或异步拒绝）记日志，下一拍照跑；自己给了 failed 的用自己的', async () => {
  const logged: string[] = []; const own: unknown[] = []; let n = 0; let m = 0;
  const timers = new Timers((type, text) => logged.push(`${type} ${text}`));
  timers.start('sync', { everyMs: 1000, run: () => { n++; throw new Error('炸了'); } });
  timers.start('async', { everyMs: 1000, run: async () => { m++; throw new Error('拒了'); } });
  timers.start('mine', { everyMs: 1000, run: () => { throw new Error('x'); }, failed: (e) => own.push(e) });
  await vi.advanceTimersByTimeAsync(2000);
  expect([n, m, own.length]).toEqual([2, 2, 2]);
  expect(logged.sort()).toEqual(['async_failed 拒了', 'async_failed 拒了', 'sync_failed 炸了', 'sync_failed 炸了']);
  timers.stop();
});

it('异步的活上一拍没完就跳过；停了之后还能等到正在跑的那一拍', async () => {
  let started = 0; let finish = () => {};
  const timers = new Timers(() => {});
  timers.start('slow', { everyMs: 1000, run: () => { started++; return new Promise<void>((resolve) => { finish = resolve; }); } });
  expect(timers.settled('slow')).toBeUndefined();
  await vi.advanceTimersByTimeAsync(3000);
  expect(started).toBe(1);
  timers.stop();
  let done = false; void timers.settled('slow')?.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0); expect(done).toBe(false);
  finish(); await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true); expect(timers.settled('slow')).toBeUndefined();
});
