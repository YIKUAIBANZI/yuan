import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFeishu } from '../../src/channels/feishu.ts';
import { createTelegram } from '../../src/channels/telegram.ts';
import type { ChannelAdapter } from '../../src/channels/types.ts';
import { createWeixin } from '../../src/channels/weixin.ts';
import { createWhatsapp } from '../../src/channels/whatsapp.ts';
import { fakeFeishu } from '../fakes/feishu.ts';
import { fakeSink, until } from '../fakes/fake-sink.ts';
import { fakeWhatsapp, WA_ME } from '../fakes/whatsapp-socket.ts';
import { memoryTelegram } from './channels-fakes.ts';

const gate = vi.hoisted(() => ({ secret: async (name: string): Promise<string> => name }));
vi.mock('../../src/secrets.ts', async (original) => ({ ...await original<object>(), channelSecret: (name: string) => gate.secret(name) }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const rest = (ms = 25) => new Promise((r) => setTimeout(r, ms));
/** 一扇门：走到这一步就停住，等测试放行。 */
function door() {
  let open!: () => void;
  let arrived!: () => void;
  const reached = new Promise<void>((r) => { arrived = r; });
  const passed = new Promise<void>((r) => { open = r; });
  return { reached, open, wait: () => { arrived(); return passed; } };
}

/** 一个停靠点：建好适配器，走到那个 await 上停住；connections 数「连了几次」。 */
type Point = () => Promise<{ adapter: ChannelAdapter; release: () => void; connections: () => number }>;

const telegram = (at: 'secret' | 'getMe' | 'getUpdates'): Point => async () => {
  const d = door();
  gate.secret = async () => { if (at === 'secret') await d.wait(); return 't'; };
  const tg = memoryTelegram((m) => (m === at ? d.wait() : undefined));
  const adapter = createTelegram({ env: {}, proxy: null, fetch: tg.fetch });
  void adapter.start(fakeSink().sink);
  await d.reached;
  return { adapter, release: d.open, connections: () => tg.calls.length };
};

const feishu = (at: 0 | 1 | 2): Point => async () => {
  const d = door();
  let n = 0;
  gate.secret = async () => { if (n++ === at) await d.wait(); return 'x'; };
  const fs = fakeFeishu();
  let made = 0;
  let open = 0;
  const adapter = createFeishu({ env: {}, client: fs.client, wsFactory: () => {
    made++; open++;
    return { start: () => (at === 2 ? d.wait() : undefined), close: () => { open--; } };
  } });
  void adapter.start(fakeSink().sink);
  await d.reached;
  // 停在 ws.start 上的：那一条已经建了，只要求停掉时关上。
  return { adapter, release: d.open, connections: () => (at === 2 ? open : made) };
};

const weixin = (at: 'poll' | 'backoff'): Point => async () => {
  let calls = 0;
  vi.stubGlobal('fetch', (_url: unknown, init: { signal: AbortSignal }) => {
    calls++;
    if (at === 'backoff') return Promise.reject(new TypeError('fetch failed'));
    return new Promise((_, no) => init.signal.addEventListener('abort', () => no(new Error('掐了'))));
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const s = fakeSink();
  writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ token: 't', botId: 'b', userId: 'u', baseUrl: 'http://wx.invalid' }));
  const adapter = createWeixin();
  await adapter.start(s.sink);
  await rest(5);
  return { adapter, release: () => {}, connections: () => calls };
};

const whatsapp = (at: 'auth' | 'open' | 'retry'): Point => async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const wa = fakeWhatsapp();
  const s = fakeSink();
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ me: { id: `${WA_ME}:7@s.whatsapp.net` } }));
  const adapter = createWhatsapp({ proxy: null, socket: wa.factory });
  const started = adapter.start(s.sink);
  if (at !== 'auth') await started;
  if (at === 'retry') wa.close(408);
  return { adapter, release: () => {}, connections: () => wa.sockets.length };
};

async function stopAt(point: Point, settle = 25): Promise<number> {
  const { adapter, release, connections } = await point();
  const before = connections();
  const stopping = adapter.stop();
  release();
  await stopping;
  await rest(settle);
  // 停之前建的那一条留着不算；之后多出来的才算。
  return connections() - before;
}

it('启动和重连里任何一个等待点上被停掉，之后都不再建连接', async () => {
  const points: [string, Point, number?][] = [
    ['telegram 读钥匙串', telegram('secret')], ['telegram getMe', telegram('getMe')], ['telegram 长轮询', telegram('getUpdates')],
    ['飞书 读 App ID', feishu(0)], ['飞书 读 Secret', feishu(1)],
    ['微信 长轮询', weixin('poll')], ['微信 退避', weixin('backoff'), 1100],
    ['WhatsApp 连着', whatsapp('open')], ['WhatsApp 退避', whatsapp('retry'), 1100],
  ];
  const late: string[] = [];
  for (const [name, point, settle] of points) if (await stopAt(point, settle) > 0) late.push(name);
  expect(late).toEqual([]);
  expect(points).toHaveLength(9);
  // ws.start 挂着时停：已经建的那条要关掉。
  const { adapter, release, connections } = await feishu(2)();
  expect(connections()).toBe(1);
  await adapter.stop();
  release();
  expect(connections()).toBe(0);
});

// 读登录态那一下 stop 还没有套接字可关，读完也不能再建。
it('WhatsApp 读登录态时被停掉就不再建套接字：收缩到 start 后立刻 stop', async () => {
  const { adapter, connections } = await whatsapp('auth')();
  await adapter.stop();
  await until(() => connections() > 0, 200).catch(() => {});
  expect(connections()).toBe(0);
});
