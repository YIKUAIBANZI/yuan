import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGateway } from '../src/channels/gateway.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import { createSender } from '../src/channels/sender.ts';
import { createWeixin } from '../src/channels/weixin.ts';
import type { ChannelView, CoreEvent } from '@yuan/shared';
import type { ChannelAdapter } from '../src/channels/types.ts';
import { yuanFixture } from './agent-helpers.ts';
import { startFakeWeixin, type FakeWeixin } from './fakes/weixin-server.ts';
import { fakeSink, until } from './fakes/fake-sink.ts';

const OWNER = 'o9cq80_banz@im.wechat';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

async function boot(o: { loggedIn?: boolean; cursor?: string; wx?: FakeWeixin } = {}) {
  const wx = o.wx ?? await startFakeWeixin();
  if (!o.wx) cleanup.push(() => wx.close());
  const s = fakeSink(o.cursor === undefined ? {} : { cursor: o.cursor });
  const owners: { id: string }[] = [];
  s.sink.bindOwner = (owner) => { owners.push(owner); };
  if (o.loggedIn) writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ token: 't', botId: 'bot@im.bot', userId: OWNER, baseUrl: wx.url }));
  const adapter: ChannelAdapter = createWeixin({ apiBase: wx.url, cdnBase: wx.cdn });
  cleanup.push(() => adapter.stop());
  await adapter.start(s.sink);
  return { wx, adapter, owners, ...s };
}

/** 真的 manager 加 gateway，微信扫上了；旁边一个现成连着的假 Telegram。 */
async function managed(emit: (e: CoreEvent) => void = () => undefined) {
  const wx = await startFakeWeixin();
  cleanup.push(() => wx.close());
  const real = globalThis.fetch;
  const f = yuanFixture();
  // 模型替身接管了 fetch；本机假微信的请求放回真的。
  const llm = vi.mocked(globalThis.fetch).getMockImplementation() as typeof fetch;
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => String(input).startsWith(wx.url) ? real(input, init) : llm(input, init));
  const other: string[] = [];
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, emit, log: () => undefined, factories: [
    () => createWeixin({ apiBase: wx.url, cdnBase: wx.cdn }),
    () => ({ id: 'telegram', binding: 'code', start: async (s) => s.setState({ state: 'connected' }), stop: async () => undefined, send: async (_to, part) => { if (part.kind === 'text') other.push(part.text); } }),
  ] });
  manager.start(createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: () => undefined, manager, onDecided: () => undefined }));
  cleanup.push(() => manager.stop());
  await manager.login('weixin');
  wx.confirm(OWNER);
  await until(() => manager.view('weixin').state === 'connected');
  return { wx, f, manager, other };
}

describe('微信适配器', () => {
  it('没登录过就是 off', async () => {
    const { states } = await boot();
    expect(states).toEqual([{ state: 'off' }]);
  });

  it('扫码：先出二维码，确认后扫码的号就是主人，存下凭据开始轮询', async () => {
    const { wx, adapter, owners, states, dir } = await boot();
    await adapter.login?.();
    expect(states.at(-1)).toMatchObject({ state: 'needs_scan', qr: expect.stringContaining('fake.weixin') });
    wx.confirm(OWNER);
    await until(() => states.at(-1)?.state === 'connected');
    expect(owners).toEqual([expect.objectContaining({ id: OWNER, chatId: OWNER })]);
    expect(existsSync(join(dir, 'creds.json'))).toBe(true);
  });

  it('刚扫上、没有消息（长轮询挂着）：当场就算已连接', async () => {
    const { wx, adapter, states } = await boot();
    wx.hold();
    await adapter.login?.();
    wx.confirm(OWNER);
    await until(() => states.at(-1)?.state === 'connected');
  });

  it('重启后没有消息：长轮询挂了 12 秒没报错，就算已连接', async () => {
    const wx = await startFakeWeixin();
    cleanup.push(() => wx.close());
    wx.hold();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { states } = await boot({ loggedIn: true, wx });
      expect(states.at(-1)).toEqual({ state: 'connecting' });
      await vi.advanceTimersByTimeAsync(12_000);
      expect(states.at(-1)).toEqual({ state: 'connected' });
    } finally { vi.useRealTimers(); }
  });

  it('等扫码时断了一下：码还能扫成', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wx, adapter, owners, states } = await boot();
    wx.breakScan(1);
    await adapter.login?.();
    await until(() => wx.scanAsks >= 1);
    wx.confirm(OWNER);
    await until(() => states.at(-1)?.state === 'connected');
    expect(owners).toHaveLength(1);
    expect(states.filter((s) => s.state === 'off')).toHaveLength(1);
    log.mockRestore();
  });

  it('微信要核对手机上的数字：说清原因，不再干等', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wx, adapter, states } = await boot();
    wx.scanAnswer('need_verifycode');
    await adapter.login?.();
    await until(() => states.at(-1)?.state === 'off');
    expect(states.at(-1)).toEqual({ state: 'off', error: '微信要核对手机上显示的数字，元还做不了这一步。' });
    const asked = wx.scanAsks;
    await new Promise((r) => setTimeout(r, 250));
    expect(wx.scanAsks).toBe(asked);
    log.mockRestore();
  });

  it('主人没开过口时主动消息换别的渠道；说过第一句后能发到微信', async () => {
    const { wx, f, manager, other } = await managed();
    manager.bind('telegram', { id: 'me', label: 'me', chatId: 'me' });
    const send = createSender({ ledger: f.ledger, manager, emit: () => undefined, log: () => undefined });
    // 来话渠道写的是微信，微信排在最前。
    const proactive = (op: string, text: string) => send({ op_id: op, attempts: 1, payload: JSON.stringify({ via: 'weixin', text, files: [], proactive: true, turn_id: 't' }) } as Parameters<typeof send>[0]);
    await proactive('p1', '早报一');
    expect(other).toEqual(['早报一']);
    expect(wx.sent).toEqual([]);
    wx.pushText(OWNER, '在吗');
    await until(() => !!manager.target('weixin')?.contextToken);
    await proactive('p2', '早报二');
    expect(wx.sent).toEqual([{ to: OWNER, text: '早报二', context_token: wx.lastToken }]);
    expect(other).toEqual(['早报一']);
  });

  it('扫上了、主人还没在微信说过话：看板拿到「先给它发一句话」；说了第一句就推一次把它收掉', async () => {
    const pushed: ChannelView[] = [];
    const { wx, manager } = await managed((e) => { if (e.type === 'channel.updated' && e.data.id === 'weixin') pushed.push(e.data); });
    expect(manager.view('weixin').speak_first).toBe(true);
    expect(pushed.at(-1)).toMatchObject({ state: 'connected', speak_first: true });
    const before = pushed.length;
    wx.pushText(OWNER, '在吗');
    await until(() => pushed.length > before);
    expect(pushed.at(-1)).toMatchObject({ state: 'connected' });
    expect(pushed.at(-1)?.speak_first).toBeUndefined();
  });

  it('正在要二维码时取消：之后不会再冒出二维码，也不报连不上', async () => {
    const { wx, adapter, states } = await boot();
    const release = wx.holdQr();
    const asking = adapter.login?.();
    await until(() => wx.qrAsks === 1);
    await adapter.logout?.();
    release();
    await asking;
    await new Promise((r) => setTimeout(r, 100));
    expect(states.at(-1)).toEqual({ state: 'off' });
    expect(states.filter((s) => s.state === 'needs_scan' || s.error)).toEqual([]);
  });

  it('从没连过、连不上微信：退回没配置并说连不上，不是一张过期的码', async () => {
    const { wx, adapter, states } = await boot();
    await wx.close();
    await adapter.login?.();
    expect(states.at(-1)).toEqual({ state: 'off', error: '连不上微信，看看网络，再扫一次。' });
  });

  it('收文本带 context_token，游标往前走；回复带上 token', async () => {
    const { wx, adapter, received, sink } = await boot({ loggedIn: true });
    const id = wx.pushText(OWNER, '你好');
    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({ channel: 'weixin', platformMsgId: String(id), sender: OWNER, chatId: OWNER, text: '你好', contextToken: `ctx-${id}` });
    await until(() => sink.cursor() === '1');
    await adapter.send({ chatId: OWNER, contextToken: `ctx-${id}` }, { kind: 'text', text: '收到' });
    expect(wx.sent).toEqual([{ to: OWNER, text: '收到', context_token: `ctx-${id}` }]);
    await expect(adapter.send({ chatId: OWNER }, { kind: 'file', path: '/tmp/x', name: 'x' })).rejects.toThrow('微信不发文件');
  });

  it('图片、文件从 CDN 下载解密进 inbox', async () => {
    const { wx, received } = await boot({ loggedIn: true });
    wx.pushImage(OWNER, Buffer.from('png-bytes'));
    wx.pushFile(OWNER, '报告.pdf', Buffer.from('pdf-bytes'));
    await until(() => received.length === 2);
    expect(readFileSync(received[0]?.files[0] ?? '', 'utf8')).toBe('png-bytes');
    expect(received[1]?.files[0]).toMatch(/报告\.pdf$/);
    expect(readFileSync(received[1]?.files[0] ?? '', 'utf8')).toBe('pdf-bytes');
  });

  it('陌生人发图片、文件：不下载、不落盘，消息照旧交给 receive；主人的照收', async () => {
    const { wx, received, sink, dir } = await boot({ loggedIn: true });
    sink.isOwner = (id) => id === OWNER;
    wx.pushFile('stranger@im.wechat', '陌生人.pdf', Buffer.from('EVIL'));
    wx.pushImage('stranger@im.wechat', Buffer.from('EVIL'));
    await until(() => received.length === 2);
    expect(received.map((m) => m.files)).toEqual([[], []]);
    expect(readdirSync(dir).filter((f) => f !== 'creds.json')).toEqual([]);
    wx.pushFile(OWNER, '我的.pdf', Buffer.from('MINE'));
    await until(() => received.length === 3);
    expect(readdirSync(dir)).toContain('我的.pdf');
    expect(received[2]?.files).toHaveLength(1);
  });

  it('登录过期（-14）进 needs_scan，不再轮询', async () => {
    const { wx, states } = await boot({ loggedIn: true });
    await until(() => states.at(-1)?.state === 'connected');
    wx.stale();
    await until(() => states.at(-1)?.state === 'needs_scan');
    expect(states.at(-1)?.error).toContain('重新扫码');
  });

  it('重启从存下的游标接着拉', async () => {
    const wx = await startFakeWeixin();
    cleanup.push(() => wx.close());
    wx.pushText(OWNER, '一'); wx.pushText(OWNER, '二');
    const { received } = await boot({ loggedIn: true, cursor: '1', wx });
    await until(() => received.length === 1);
    expect(received[0]?.text).toBe('二');
    expect(wx.bufs[0]).toBe('1');
  });

  it('正在输入：先拿 typing_ticket，再开、关', async () => {
    const { wx, adapter } = await boot({ loggedIn: true });
    await adapter.typing?.({ chatId: OWNER, contextToken: 'ctx-1' }, true);
    await adapter.typing?.({ chatId: OWNER, contextToken: 'ctx-1' }, false);
    expect(wx.typing).toEqual([1, 2]);
  });
});
