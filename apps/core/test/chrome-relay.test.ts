import { afterEach, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Relay } from '../src/chrome/relay.ts';
import { present, waitFor } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Reply = { id?: number; sessionId?: string; method?: string; params?: unknown; result?: unknown; error?: { message: string } };

async function setup() {
  const calls: { method: string; params: unknown[] }[] = [];
  /** hold：扣住某句的回话；seen：扩展收到某句时干点什么（比如引出事件）。 */
  const ext: { hold?: (command: string, sessionId?: string) => Promise<unknown> | undefined; seen?: (command: string) => void } = {};
  const link = { call: async <T>(method: string, ...params: unknown[]) => {
    calls.push({ method, params });
    const [target, command] = params as [{ tabId: number; sessionId?: string }, string];
    if (command === 'Target.getTargetInfo') return { targetInfo: { targetId: `target-${target.tabId}`, type: 'page' } } as T;
    ext.seen?.(command);
    await ext.hold?.(command, target.sessionId);
    return { from: command } as T;
  } };
  /** 光标那头听到的：接了哪页、走到哪、放手时页还接没接着。 */
  const hand: unknown[][] = [];
  const relay = new Relay(link, { take: async (...a) => { hand.push(['take', ...a]); }, stay: () => { hand.push(['stay']); }, move: (...a) => { hand.push(['move', ...a]); }, leave: (...a) => { hand.push(['leave', ...a]); } });
  const url = await relay.listen();
  cleanups.push(() => relay.close());
  const connect = async (to = url) => {
    const ws = new WebSocket(to);
    const got: Reply[] = [];
    ws.on('message', (data) => got.push(JSON.parse(String(data)) as Reply));
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    cleanups.push(() => ws.close());
    let id = 0;
    const send = async (method: string, params?: object, sessionId?: string) => {
      const mine = ++id;
      ws.send(JSON.stringify({ id: mine, method, ...(params && { params }), ...(sessionId && { sessionId }) }));
      await waitFor(() => got.some((m) => m.id === mine));
      return present(got.find((m) => m.id === mine));
    };
    return { ws, got, send };
  };
  const sent = () => calls.filter((c) => c.method === 'debugger.sendCommand').map((c) => c.params[1]);
  return { relay, url, calls, sent, connect, ext, hand };
}

it('地址不带口令的连不上', async () => {
  const s = await setup();
  await expect(s.connect(`ws://${new URL(s.url).host}/`)).rejects.toThrow();
  await expect(s.connect(`ws://${new URL(s.url).host}/guess`)).rejects.toThrow();
});

it('没有当前页：什么请求都回错，说没接着哪一页', async () => {
  const s = await setup();
  const c = await s.connect();
  for (const method of ['Browser.getVersion', 'Target.setAutoAttach', 'Target.getTargetInfo']) {
    expect((await c.send(method)).error?.message).toBe('现在没有接着哪一页');
  }
  expect(s.calls).toEqual([]);
});

it('有当前页：连上来只看到这一页', async () => {
  const s = await setup();
  await s.relay.show(7);
  expect(s.calls[0]).toEqual({ method: 'debugger.attach', params: [{ tabId: 7 }] });
  const c = await s.connect();
  expect((await c.send('Browser.getVersion')).result).toMatchObject({ protocolVersion: '1.3' });
  expect((await c.send('Target.setAutoAttach', { autoAttach: true })).result).toEqual({});
  expect(c.got.filter((m) => m.method === 'Target.attachedToTarget')).toEqual([{ method: 'Target.attachedToTarget',
    params: { sessionId: 'page', targetInfo: { targetId: 'target-7', type: 'page', attached: true }, waitingForDebugger: false } }]);
  expect((await c.send('Target.getTargetInfo', undefined, 'page')).result).toEqual({ targetInfo: { targetId: 'target-7', type: 'page' } });

  // 别的命令照转，子框架带自己的 sessionId；只有当前页的事件回得来。
  expect((await c.send('DOM.enable', {}, 'page')).result).toEqual({ from: 'DOM.enable' });
  expect(s.calls.at(-1)?.params).toEqual([{ tabId: 7 }, 'DOM.enable', {}]);
  await c.send('DOM.enable', {}, 'frame-1');
  expect(s.calls.at(-1)?.params[0]).toEqual({ tabId: 7, sessionId: 'frame-1' });
  s.relay.event({ tabId: 8 }, 'Page.loadEventFired', { n: 8 });
  s.relay.event({ tabId: 7 }, 'Page.loadEventFired', { n: 7 });
  await waitFor(() => c.got.some((m) => m.method === 'Page.loadEventFired'));
  expect(c.got.filter((m) => m.method === 'Page.loadEventFired')).toEqual([{ sessionId: 'page', method: 'Page.loadEventFired', params: { n: 7 } }]);
});

it('切到最前不转给扩展；开页、关页被拒', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  const before = s.calls.length;
  expect((await c.send('Page.bringToFront', undefined, 'page')).result).toEqual({});
  expect((await c.send('Target.createTarget', { url: 'about:blank' })).error?.message).toContain('open_tab');
  expect((await c.send('Target.closeTarget', { targetId: 'target-7' }, 'page')).error?.message).toContain('use_tab');
  expect(s.calls).toHaveLength(before);
});

it('换页：旧连接断开，新连的看到新页；换到同一页不动', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  await s.relay.show(7);
  expect((await c.send('Target.getTargetInfo')).result).toMatchObject({ targetInfo: { targetId: 'target-7' } });
  const closed = new Promise((resolve) => c.ws.once('close', resolve));
  await s.relay.show(8);
  await closed;
  expect(s.calls).toContainEqual({ method: 'debugger.detach', params: [{ tabId: 7 }] });
  expect((await (await s.connect()).send('Target.getTargetInfo')).result).toMatchObject({ targetInfo: { targetId: 'target-8' } });
});

it('idle() 等进行中的点击、按键都有回音', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  s.ext.hold = () => held;
  const click = c.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, 'page');
  await waitFor(() => s.sent().includes('Input.dispatchMouseEvent'));
  let done = false;
  const idle = s.relay.idle().then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(done).toBe(false);
  release();
  await idle;
  expect((await click).result).toEqual({ from: 'Input.dispatchMouseEvent' });
});

it('Runtime.enable 排在框架的回话后面：引出来的事件不会抢在前头，别的命令照常先过', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  s.ext.hold = (command) => (command === 'Page.getFrameTree' ? held : undefined);
  // 事件要过一趟线才回得来，不会在转发的同一刻就到。
  s.ext.seen = (command) => { if (command === 'Runtime.enable') setImmediate(() => s.relay.event({ tabId: 7 }, 'Runtime.executionContextCreated')); };
  const before = s.sent().length;
  const tree = c.send('Page.getFrameTree', undefined, 'page');
  const runtime = c.send('Runtime.enable', undefined, 'page');
  // 后两句有了回话，排在它们前面的 Runtime.enable 一定也进过中转了。
  await c.send('Page.enable', undefined, 'page');
  await c.send('Network.enable', undefined, 'page');
  expect(s.sent().slice(before)).toEqual(['Page.getFrameTree', 'Page.enable', 'Network.enable']);
  release();
  const [treeReply] = await Promise.all([tree, runtime]);
  expect(s.sent().slice(before)).toEqual(['Page.getFrameTree', 'Page.enable', 'Network.enable', 'Runtime.enable']);
  await waitFor(() => c.got.some((m) => m.method === 'Runtime.executionContextCreated'));
  const at = (match: (m: Reply) => boolean) => c.got.findIndex(match);
  expect(at((m) => m.method === 'Runtime.executionContextCreated')).toBeGreaterThan(at((m) => m.id === treeReply.id));
});

it('子框架各等各的：主会话的框架回话扣着，不挡子会话的 Runtime.enable', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  const release: Record<string, () => void> = {};
  s.ext.hold = (command, sessionId = 'page') => (command === 'Page.getFrameTree' ? new Promise<void>((resolve) => { release[sessionId] = resolve; }) : undefined);
  const enabled = () => s.calls.filter((x) => x.params[1] === 'Runtime.enable').map((x) => x.params[0]);
  void c.send('Page.getFrameTree', undefined, 'page');
  const main = c.send('Runtime.enable', undefined, 'page');
  // 子会话没问过框架：直接过。
  await c.send('Runtime.enable', undefined, 'frame-1');
  expect(enabled()).toEqual([{ tabId: 7, sessionId: 'frame-1' }]);
  // 子会话问了：只等自己那句。
  const tree = c.send('Page.getFrameTree', undefined, 'frame-2');
  const child = c.send('Runtime.enable', undefined, 'frame-2');
  await waitFor(() => release['frame-2'] !== undefined);
  expect(enabled()).toHaveLength(1);
  present(release['frame-2'])();
  await Promise.all([tree, child]);
  expect(enabled()).toEqual([{ tabId: 7, sessionId: 'frame-1' }, { tabId: 7, sessionId: 'frame-2' }]);
  present(release.page)();
  await main;
  expect(enabled().at(-1)).toEqual({ tabId: 7 });
});

it('光标跟着元的点击和滚动走，松开那下不重复报；翻了页马上补上；放手时趁页还接着就收拾', async () => {
  const s = await setup();
  await s.relay.show(7);
  const c = await s.connect();
  const mouse = (type: string, x: number, y: number) => c.send('Input.dispatchMouseEvent', { type, x, y }, 'page');
  await mouse('mouseMoved', 10, 20);
  await mouse('mousePressed', 10, 20);
  await mouse('mouseReleased', 10, 20);
  await mouse('mouseWheel', 30, 40);
  await c.send('Input.insertText', { text: '你好' }, 'page');
  s.relay.event({ tabId: 7 }, 'Page.domContentEventFired');
  await s.relay.drop();
  expect(s.hand.filter(([what]) => what !== 'leave')).toEqual([['take', 7, 'target-7'], ['move', 10, 20, false], ['move', 10, 20, true], ['move', 30, 40, false], ['stay']]);
  expect(s.hand.filter(([what]) => what === 'leave').at(-2)).toEqual(['leave', true]);
});
