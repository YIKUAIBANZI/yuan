import { afterEach, expect, it, vi } from 'vitest';
import { forAll } from './kit.ts';
import { rig, service, stubServices } from './mcp-rig.ts';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

type Fault = 'network' | 'timeout' | 500 | 502 | 503 | 429 | 404;
const fail = (f: Fault) => {
  if (f === 'network') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  if (f === 'timeout') throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
  return new Response('no', { status: f });
};
// 断着的时候可以很久；恢复以后半小时内必须回来（最长的那档间隔）。
const RECOVER_MS = 31 * 60_000;

it('任意长短、任意错法的网络故障过去以后，没被主人断开的连接器回到已连接；断开的不再连', async () => {
  let down: Fault | undefined;
  const svc = service({ before: () => (down === undefined ? undefined : fail(down)) });
  stubServices({ 'svc.test': svc });
  const seen = { atStart: 0, later: 0, disconnected: 0, retried: 0 };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await forAll((d) => ({ atStart: d.bool(), phases: d.list((x) => ({ fault: x.pick(['network', 'timeout', 500, 502, 503, 429, 404] as const), minutes: x.int(0, 90), called: x.bool() }), 1, 3),
    disconnect: d.pick([undefined, undefined, 0, 1, 2] as const) }), async ({ atStart, phases, disconnect }) => {
    down = atStart ? phases[0]?.fault : undefined;
    const { hub } = await rig({ x: { url: 'http://svc.test/mcp' } });
    let off = false;
    for (const [i, { fault, minutes, called }] of phases.entries()) {
      down = fault;
      if (called) await hub.call('x', 'echo', {}).catch(() => undefined);
      if (disconnect === i) { await hub.disconnect('x'); off = true; }
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      down = undefined;
      // 好着的时候有一次调用：连着但会话已坏的那种靠它发现。
      await hub.call('x', 'echo', {}).catch(() => undefined);
    }
    await vi.advanceTimersByTimeAsync(RECOVER_MS);
    if (off) {
      seen.disconnected++;
      const hits = svc.seen.length;
      await vi.advanceTimersByTimeAsync(RECOVER_MS);
      expect(hub.servers()[0]?.state).toBe('off');
      expect(svc.seen).toHaveLength(hits);
    } else {
      if (atStart) seen.atStart++; else seen.later++;
      expect(hub.servers()[0]?.state).toBe('on');
      expect((await hub.call('x', 'echo', {})).text).toBe('ok');
    }
    await hub.close();
    svc.seen.length = 0;
  }, { runs: 150 });
  expect(Math.min(seen.atStart, seen.later, seen.disconnected)).toBeGreaterThan(20);
});
