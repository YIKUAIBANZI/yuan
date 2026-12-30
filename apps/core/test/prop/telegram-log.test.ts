import { afterEach, expect, it, vi } from 'vitest';
import { createTelegram } from '../../src/channels/telegram.ts';
import type { ChannelSink } from '../../src/channels/types.ts';
import { forAll, type Draw } from './kit.ts';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const causes = [['ECONNRESET', 'read ECONNRESET'], ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:7897'], ['ENOTFOUND', 'getaddrinfo ENOTFOUND api'], ['UND_ERR_ABORTED', 'Proxy response (502) !== 200']] as const;
type Outage = { cause: number; depth: number }[];
const outage = (d: Draw): Outage => d.list((x) => ({ cause: x.int(0, causes.length - 1), depth: x.int(1, 2) }), 1, 2).flatMap((f) => Array.from({ length: d.int(1, 4) }, () => f));
/** 外层永远只说 fetch failed，真原因在链子里。 */
const failure = ({ cause, depth }: Outage[number]) => {
  const [code, message] = causes[cause] as (typeof causes)[number];
  let inner: Error = Object.assign(new Error(message), { code });
  if (depth === 2) inner = new Error('Request was cancelled.', { cause: inner });
  return new TypeError('fetch failed', { cause: inner });
};
const reply = (url: string) => ({ json: async () => ({ ok: true, result: url.endsWith('/getUpdates') ? [] : {} }) }) as unknown as Response;

it('任意成败序列里，同一原因的一段断线只记开头和恢复两行，带着真原因', async () => {
  const seen = { repeats: 0, changes: 0, outages: 0 };
  await forAll((d) => d.list(outage, 1, 3), async (outages) => {
    vi.useFakeTimers();
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.slice(1).join(' ')); });
    // 先连上一次；每段断线之后接一次通的长轮询。null 是这次通。
    const script: (Outage[number] | null)[] = [null, null];
    for (const o of outages) { script.push(...o, null); if (o.length) script.push(null); }
    let at = 0; let drained = false;
    const doFetch = (async (url: string, init: { signal: AbortSignal }) => {
      if (at >= script.length) { drained = true; return new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(new Error('stop')))); }
      const step = script[at++];
      // 恢复那一步要落在 getUpdates 上，getMe 通了不算。
      if (step) throw failure(step);
      if (url.endsWith('/getMe') && script[at - 2]) at--;
      return reply(url);
    }) as unknown as typeof fetch;
    const adapter = createTelegram({ env: { YUAN_SECRET_TELEGRAM_BOT_TOKEN: 't:secret' }, proxy: null, apiBase: 'http://x', fetch: doFetch });
    await adapter.start({ setState: () => {}, cursor: () => null, setCursor: () => {} } as unknown as ChannelSink);
    for (let i = 0; !drained && i < 200; i++) await vi.advanceTimersByTimeAsync(10_000);
    const stopped = adapter.stop(); await vi.advanceTimersByTimeAsync(10_000); await stopped;
    expect(drained).toBe(true);
    const want: string[] = [];
    for (const o of outages) {
      seen.outages++;
      o.forEach((f, i) => {
        const before = o[i - 1];
        const same = before && before.cause === f.cause && before.depth === f.depth;
        if (same) seen.repeats++; else { want.push((causes[f.cause] as (typeof causes)[number])[1]); if (before) seen.changes++; }
      });
      want.push('恢复');
    }
    expect(lines.length, lines.join('\n')).toBe(want.length);
    want.forEach((w, i) => expect(lines[i]).toContain(w));
    vi.useRealTimers(); vi.restoreAllMocks();
  }, { runs: 80 });
  expect(Math.min(seen.repeats, seen.changes, seen.outages)).toBeGreaterThan(20);
});
