import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTelegram } from '../../src/channels/telegram.ts';
import type { ChannelSink, StatePatch } from '../../src/channels/types.ts';
import { fakeSink } from '../fakes/fake-sink.ts';
import { memoryTelegram } from './channels-fakes.ts';
import { forAll } from './kit.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // AbortSignal.timeout 不归假时钟管。
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException('超时', 'TimeoutError')), ms);
    return c.signal;
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const hang = () => new Promise<void>(() => {});
const env = { YUAN_SECRET_TELEGRAM_BOT_TOKEN: 't' };
const start = async (fetch: typeof globalThis.fetch, sink: ChannelSink) => {
  const adapter = createTelegram({ env, proxy: null, fetch });
  await adapter.start(sink);
  return adapter;
};
// 长轮询 30 秒加 15 秒宽限，再加第一档退避。
const BOUND = 45_000 + 1000;

it('收消息的哪一次请求永不回话，都在长轮询时长加 15 秒内掐掉再试', async () => {
  const hit = new Set<string>();
  await forAll((d) => d.int(0, 6), async (nth) => {
    let n = 0;
    const tg = memoryTelegram((method) => { if (n++ === nth) { hit.add(method); return hang(); } return method === 'getUpdates' ? new Promise<void>((r) => setTimeout(r, 1000)) : undefined; });
    let pushed = 0;
    // 让长轮询一直有东西回，走得到第 nth 次。
    const feed = setInterval(() => tg.push({ update_id: ++pushed }), 500);
    const adapter = await start(tg.fetch, fakeSink().sink);
    for (let i = 0; i < 20 && tg.calls.length <= nth; i++) await vi.advanceTimersByTimeAsync(1000);
    const before = tg.calls.length;
    expect(before).toBe(nth + 1);
    await vi.advanceTimersByTimeAsync(BOUND);
    expect(tg.calls.length).toBeGreaterThan(before);
    clearInterval(feed);
    await adapter.stop();
  }, { runs: 30 });
  expect([...hit].sort()).toEqual(['getMe', 'getUpdates']);
});

// 活着的缺口：取附件的两步（getFile、下载）没带超时，挂住就堵住整个收消息循环。
it.fails('附件下载挂住时 45 秒内放弃：收缩到 getFile 一次不回话', async () => {
  await forAll((d) => d.pick(['getFile', 'download'] as const), async (stuck) => {
    const tg = memoryTelegram((method) => (method === stuck ? hang() : undefined));
    const s = fakeSink();
    const adapter = await start(tg.fetch, s.sink);
    tg.push({ update_id: 1, message: { message_id: 1, chat: { id: 1, type: 'private' }, document: { file_id: 'f', file_name: 'a' } } });
    await vi.advanceTimersByTimeAsync(BOUND);
    const got = s.received.length;
    void adapter.stop();
    expect(got).toBe(1);
  }, { runs: 4 });
});

type Step = { fail: boolean; takes: number; sleeps: number };
const gen = (d: Parameters<Parameters<typeof forAll>[0]>[0]): Step[] => d.list(() => ({
  fail: d.int(0, 9) < 7,
  // 一次请求最多挂 40 秒（getMe 10 秒，都不到超时）；睡眠跳变至少 100 秒，醒着时两次失败隔不到 60 秒。
  takes: d.pick([0, 5_000, 40_000, 40_000]),
  sleeps: d.pick([0, 0, 0, 0, 0, 100_000, 3_600_000]),
}), 1, 14);

it('只有醒着连续断满两分钟（或启动就连不上）才报断开，报过之后长轮询通了才说连上', async () => {
  const seen = { reported: 0, sleptThrough: 0, short: 0, back: 0 };
  await forAll(gen, async (script) => {
    let i = 0;
    let everUp = false;
    let span = 0;
    let fails = 0;
    let lastFail = 0;
    let down = false;
    let slept = false;
    let since = 0;
    const states: StatePatch[] = [];
    let expected: string[] = [];
    const say = (state: string) => { if (expected.at(-1) !== state) expected.push(state); };
    const tg = memoryTelegram(async (method) => {
      // 剧本演完网络就一直好着。
      const step = script[i] ?? { fail: false, takes: 0, sleeps: 0 };
      i++;
      await new Promise<void>((r) => setTimeout(r, method === 'getMe' ? Math.min(step.takes, 10_000) : step.takes));
      if (!step.fail) {
        // 照规矩记一笔「看板该看到什么」。
        if (method === 'getMe') { everUp = true; if (!down) say('connected'); }
        else { fails = 0; if (down) { down = false; seen.back++; say('connected'); } }
        return;
      }
      if (step.sleeps) vi.setSystemTime(Date.now() + step.sleeps);
      const now = Date.now();
      if (fails === 0 || step.sleeps > 0) { since = now; if (fails > 0) slept = true; }
      fails++;
      lastFail = now;
      span = lastFail - since;
      if (span >= 120_000 || (!everUp && fails > 1)) { down = true; say('disconnected'); }
      throw new TypeError('fetch failed');
    });
    const s = fakeSink();
    // 长轮询成功时回一批空的，好让循环接着走。
    const feed = setInterval(() => tg.push({ update_id: 1 }), 2000);
    const adapter = await start(tg.fetch, { ...s.sink, setState: (p) => states.push(p) });
    for (let k = 0; k < 200 && i < script.length; k++) await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(20_000);
    clearInterval(feed);
    await adapter.stop();
    const got = states.map((p) => p.state).filter((x, k, a) => x !== 'connecting' && x !== a[k - 1]);
    expected = expected.filter((x, k, a) => x !== a[k - 1]);
    expect(got).toEqual(expected);
    if (expected.includes('disconnected')) seen.reported++;
    else if (script.some((x) => x.fail)) seen.short++;
    if (slept && !expected.includes('disconnected')) seen.sleptThrough++;
  }, { runs: 250 });
  expect(seen.reported).toBeGreaterThan(30);
  expect(seen.short).toBeGreaterThan(30);
  expect(seen.sleptThrough).toBeGreaterThan(10);
  expect(seen.back).toBeGreaterThan(5);
});

it('无论退避到第几档、停在哪一刻，stop 不用等时钟走就返回', async () => {
  let midBackoff = 0;
  await forAll((d) => ({ fails: d.int(1, 7), into: d.int(0, 9_999) }), async ({ fails, into }) => {
    let n = 0;
    const tg = memoryTelegram(() => { if (n < fails) { n++; return Promise.reject(new TypeError('fetch failed')); } return hang(); });
    const adapter = await start(tg.fetch, fakeSink().sink);
    for (let i = 0; i < 100 && n < fails; i++) await vi.advanceTimersByTimeAsync(500);
    expect(n).toBe(fails);
    await vi.advanceTimersByTimeAsync(into);
    if (tg.calls.length === fails) midBackoff++;
    let stopped = false;
    void adapter.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(true);
  }, { runs: 100 });
  expect(midBackoff).toBeGreaterThan(20);
});
