/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StatePatch } from '../../src/channels/types.ts';
import { createWeixin } from '../../src/channels/weixin.ts';
import { fakeSink } from '../fakes/fake-sink.ts';
import { forAll } from './kit.ts';

// 退避那几秒归假时钟管。
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number, value?: unknown, o?: { signal?: AbortSignal }) => new Promise((ok, no) => {
  if (o?.signal?.aborted) { no(new Error('掐了')); return; }
  const timer = setTimeout(() => ok(value), ms);
  o?.signal?.addEventListener('abort', () => { clearTimeout(timer); no(new Error('掐了')); });
}) }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException('超时', 'TimeoutError')), ms);
    return c.signal;
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const after = (ms: number, signal: AbortSignal) => new Promise<void>((ok, no) => {
  if (signal.aborted) { no(signal.reason as Error); return; }
  const t = setTimeout(ok, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); no(signal.reason as Error); });
});
const json = (body: object) => new Response(JSON.stringify(body));
const confirmed = { status: 'confirmed', bot_token: 't', ilink_bot_id: 'b', ilink_user_id: 'u', baseurl: 'http://wx.invalid' };

type Answer = 'wait' | 'scaned' | 'expired' | 'drop' | 'http500' | 'need_verifycode' | 'banned' | 'confirmed';

it('扫码途中任意的状态、断网和取消：取消后没有下文，不认识的状态说出原因，连错不到五次不算失败', async () => {
  const seen = { cancel: 0, unknown: 0, survived: 0, gaveUp: 0, confirmed: 0 };
  await forAll((d) => ({
    // 一半的剧本网很差，连错五次才走得到。
    script: (d.bool() ? d.list(() => d.pick(['drop', 'drop', 'drop', 'http500', 'http500', 'http500', 'wait', 'confirmed'] as const), 1, 14)
      : d.list(() => d.pick(['wait', 'wait', 'scaned', 'expired', 'drop', 'http500', 'need_verifycode', 'banned', 'confirmed'] as const), 1, 10)) as Answer[],
    // 第几次请求回来之前主人点了取消（二维码那次也算）。
    cancelAt: d.bool() ? d.int(0, 8) : -1,
    how: d.pick(['logout', 'stop'] as const),
  }), async ({ script, cancelAt, how }) => {
    let asks = 0;
    let requests = 0;
    let step = 0;
    let cancelled: number | null = null;
    const states: StatePatch[] = [];
    let owners = 0;
    const s = fakeSink();
    const sink = { ...s.sink, setState: (p: StatePatch) => { states.push(p); }, bindOwner: () => { owners++; } };
    const adapter = createWeixin({ apiBase: 'http://wx.invalid' });
    // 登出、停掉一返回就记下已经报过几条，之后什么都不该有。
    const cancel = () => { void (how === 'logout' ? adapter.logout!() : adapter.stop()).then(() => { cancelled = states.length; }); };
    vi.stubGlobal('fetch', async (url: URL, init: { signal: AbortSignal }) => {
      if (url.pathname.endsWith('getupdates')) { await after(60_000, init.signal); return json({ ret: 0 }); }
      const here = requests++;
      if (here === cancelAt) { cancel(); }
      await after(10, init.signal);
      if (url.pathname.endsWith('get_bot_qrcode')) return json({ qrcode: `q${++asks}`, qrcode_img_content: `img${asks}` });
      const a = script[step++] ?? 'wait';
      if (a === 'drop') throw new TypeError('fetch failed');
      if (a === 'http500') return new Response('', { status: 500 });
      return json(a === 'confirmed' ? confirmed : { status: a });
    });
    await adapter.start(sink);
    void adapter.login!();
    // 走到剧本演完，或者没有新请求了（终点到了、取消了）。
    for (let idle = 0, seenAt = -1; step < script.length && idle < 3;) {
      await vi.advanceTimersByTimeAsync(1100);
      idle = requests === seenAt ? idle + 1 : 0;
      seenAt = requests;
    }
    await vi.advanceTimersByTimeAsync(2500);
    // 独立推一遍：剧本里第一个终点是什么。
    let errors = 0;
    let end: 'confirmed' | 'unknown' | 'errors' | 'none' = 'none';
    let word = '';
    for (const a of script) {
      if (a === 'drop' || a === 'http500') { if (++errors === 5) { end = 'errors'; break; } continue; }
      if (errors) seen.survived++;
      errors = 0;
      if (a === 'confirmed') { end = 'confirmed'; break; }
      if (a === 'need_verifycode' || a === 'banned') { end = 'unknown'; word = a; break; }
    }
    if (cancelled !== null) {
      seen.cancel++;
      expect(states.slice(cancelled)).toEqual([]);
    } else {
      const last = states.at(-1)!;
      if (end === 'confirmed') { seen.confirmed++; expect([last.state, owners]).toEqual(['connected', 1]); }
      else if (end === 'unknown') { seen.unknown++; expect(last).toEqual({ state: 'off', error: expect.stringContaining(word === 'banned' ? 'banned' : '数字') }); }
      else if (end === 'errors') { seen.gaveUp++; expect(last).toEqual({ state: 'off', error: expect.any(String) }); }
      else expect(last.state).toBe('needs_scan');
    }
    await adapter.stop();
  }, { runs: 240 });
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(10);
});

it('扫上了或凭据还在的重启，长轮询回得再慢、有没有消息，都在有界时间内算已连接', async () => {
  let held = 0;
  await forAll((d) => ({ fresh: d.bool(), answersAfter: d.pick([500, 2_000, 5_000, 20_000, 34_000, 100_000]), messages: d.int(0, 1) }), async ({ fresh, answersAfter, messages }) => {
    const states: string[] = [];
    const s = fakeSink();
    if (!fresh) writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ token: 't', botId: 'b', userId: 'u', baseUrl: 'http://wx.invalid' }));
    vi.stubGlobal('fetch', async (url: URL, init: { signal: AbortSignal }) => {
      if (url.pathname.endsWith('get_bot_qrcode')) return json({ qrcode: 'q', qrcode_img_content: 'img' });
      if (url.pathname.endsWith('get_qrcode_status')) return json(confirmed);
      await after(answersAfter || 10, init.signal);
      return json({ ret: 0, msgs: messages ? [{ message_type: 1, message_id: 1, from_user_id: 'u', item_list: [] }] : [] });
    });
    const adapter = createWeixin({ apiBase: 'http://wx.invalid' });
    await adapter.start({ ...s.sink, setState: (p) => states.push(p.state) });
    if (fresh) await adapter.login!();
    if (answersAfter > 12_000) held++;
    // 刚扫上的当场算；重启的至多等过建连接那十秒出头。
    await vi.advanceTimersByTimeAsync(fresh ? 100 : 15_000);
    expect(states.at(-1)).toBe('connected');
    await adapter.stop();
  }, { runs: 30 });
  expect(held).toBeGreaterThan(8);
});
