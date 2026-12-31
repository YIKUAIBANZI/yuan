import { rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { openLlmPort, upstreamUrl } from '../../src/workers/llm-port.ts';
import { forAll } from './kit.ts';
import { shortTmp } from '../helpers.ts';
import { platform } from '../../src/platform/index.ts';

const BASES = ['https://api.example.com/v1', 'https://api.example.com', 'http://127.0.0.1:8080/openai/v1/', 'https://gw.test:444/a/b'];
const PIECES = ['/', '/', '//', '\\', '..', '.', 'v1', 'chat', 'evil.example', 'http:', 'https://', '%2f', '%2e', '%5c', '@', ':', '?', '#', '\t', ' ', 'a', '127.0.0.1'];

it('任意请求路径要么被拒，要么仍发给配置的那台主机', async () => {
  const seen = { sent: 0, refused: 0, hostile: 0 };
  await forAll((d) => ({ base: d.pick(BASES), path: `${d.pick(['/', '//', '', 'http://', '/\\', '\\\\'])}${d.text(PIECES, 7)}`, full: d.int(0, 5) === 0 }), ({ base, path, full }) => {
    // 解析不了而抛出也是拒绝：请求没发出去。
    const target = ((): URL | undefined => { try { return upstreamUrl({ provider: 'p', api: 'openai-completions', baseUrl: base, model: 'm', ...(full && { fullUrl: true }) }, path); } catch (error) { if (error instanceof TypeError) return undefined; throw error; } })();
    if (full) { expect(target?.href).toBe(new URL(base).href); return; }
    if (path.includes('evil')) seen.hostile++;
    if (!target) { seen.refused++; return; }
    seen.sent++;
    expect(target.protocol).toBe(new URL(base).protocol);
    expect(target.host).toBe(new URL(base).host);
    expect(target.username + target.password).toBe('');
  }, { runs: 4000 });
  expect(Math.min(seen.sent, seen.refused, seen.hostile)).toBeGreaterThan(100);
});

const BODY = Array.from({ length: 6 }, (_, i) => `data: ${i} ${'x'.repeat(20)}\n\n`).join('');

it('客户端在流的任意字节处断开，进程不崩，别的请求和下一个请求都收得全', async () => {
  const upstream = createServer((req, res) => {
    req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' });
    let at = 0;
    const timer = setInterval(() => { res.write(BODY.slice(at, at += 29)); if (at >= BODY.length) { clearInterval(timer); res.end(); } }, 2);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const dir = shortTmp();
  const port = await openLlmPort(platform.ipc.path(dir, 's'), { provider: 'f', api: 'openai-completions', baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, model: 'm' }, 'k');
  const crashes: unknown[] = []; const onCrash = (e: unknown) => crashes.push(e);
  process.on('uncaughtException', onCrash); process.on('unhandledRejection', onCrash);
  // cut：收到这么多字节就走；-1 是发完请求头就走，-2 是请求体发一半就走。
  const call = (cut: number) => new Promise<string>((resolve) => {
    let got = '';
    const req = request({ socketPath: port.socket, path: '/v1/x', method: 'POST', headers: { 'x-yuan-token': port.token, ...(cut === -2 && { 'content-length': '100' }) } });
    req.on('error', () => resolve(got));
    req.on('response', (res) => {
      res.on('error', () => {}); res.on('close', () => resolve(got));
      res.on('data', (chunk: Buffer) => { got += chunk; if (cut >= 0 && got.length >= cut) req.destroy(); });
      if (cut === 0) req.destroy();
    });
    if (cut === -2) { req.write('{'); setImmediate(() => { req.destroy(); resolve(got); }); return; }
    req.end('{}', () => { if (cut === -1) setImmediate(() => { req.destroy(); resolve(got); }); });
  });
  const seen = { cut: 0, mid: 0, whole: 0 };
  try {
    await forAll((d) => d.list(() => d.bool() ? d.int(-2, BODY.length - 30) : null, 1, 4), async (cuts) => {
      const got = await Promise.all(cuts.map((cut) => call(cut ?? Number.POSITIVE_INFINITY)));
      await delay(10);
      expect(crashes).toEqual([]);
      cuts.forEach((cut, i) => {
        if (cut === null) { expect(got[i]).toBe(BODY); seen.whole++; return; }
        seen.cut++; if ((got[i]?.length ?? 0) > 0 && (got[i]?.length ?? 0) < BODY.length) seen.mid++;
      });
      expect(await call(Number.POSITIVE_INFINITY)).toBe(BODY);
    }, { runs: 40 });
  } finally {
    process.off('uncaughtException', onCrash); process.off('unhandledRejection', onCrash);
    port.close(); upstream.closeAllConnections(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
  expect(seen.cut).toBeGreaterThan(40);
  expect(seen.mid).toBeGreaterThan(20);
  expect(seen.whole).toBeGreaterThan(20);
});
