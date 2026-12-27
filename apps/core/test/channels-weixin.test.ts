import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWeixin } from '../src/channels/weixin.ts';
import type { ChannelAdapter } from '../src/channels/types.ts';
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
