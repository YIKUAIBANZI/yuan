import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWhatsapp } from '../src/channels/whatsapp.ts';
import { fakeWhatsapp, WA_ME } from './fakes/whatsapp-socket.ts';
import { fakeSink, until } from './fakes/fake-sink.ts';

const JID = `${WA_ME}@s.whatsapp.net`;
let stop: (() => Promise<void>) | undefined;
afterEach(async () => { await stop?.(); stop = undefined; vi.restoreAllMocks(); });
const tick = (ms = 40) => new Promise(r => setTimeout(r, ms));

async function boot() {
  const wa = fakeWhatsapp();
  const s = fakeSink();
  const owners: { id: string; chatId: string }[] = [];
  s.sink.bindOwner = (owner) => { owners.push(owner); };
  const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
  stop = () => adapter.stop();
  await adapter.start(s.sink);
  return { wa, adapter, owners, ...s };
}

async function scanned() {
  const b = await boot();
  await b.adapter.login?.();
  await until(() => b.wa.sockets.length === 1);
  b.wa.scan();
  await until(() => b.wa.sent.length === 1 && b.states.at(-1)?.state === 'connected' && existsSync(join(b.dir, 'creds.json')));
  // 扫上那句单独有测试；后面的只看各自发的。
  b.wa.sent.length = 0;
  return b;
}

describe('WhatsApp 适配器', () => {
  it('没登录过就是 off', async () => {
    const { states } = await boot();
    expect(states).toEqual([{ state: 'off' }]);
  });

  it('扫码：出二维码，配对后扫码的号是主人，凭据落盘', async () => {
    const { states, owners, dir } = await scanned();
    expect(states.map(s => s.state)).toContain('needs_scan');
    expect(states.find(s => s.state === 'needs_scan')?.qr).toBe('fake-wa-qr');
    expect(owners).toEqual([expect.objectContaining({ id: JID, chatId: JID })]);
    expect(existsSync(join(dir, 'creds.json'))).toBe(true);
  });

  it('从没连过点扫码：先报在连；没等到二维码就断了，说连不上，出过码的才说过期', async () => {
    const { wa, adapter, states } = await boot();
    await adapter.login?.();
    expect(states.at(-1)).toEqual({ state: 'connecting' });
    await until(() => wa.sockets.length === 1);
    wa.close(408);
    expect(states.at(-1)).toMatchObject({ state: 'off', error: expect.stringContaining('连不上 WhatsApp') });
    await adapter.login?.();
    await until(() => wa.sockets.length === 2);
    wa.sockets.at(-1)?.ev.emit('connection.update', { qr: 'fake-wa-qr' });
    wa.close(408);
    expect(states.at(-1)).toEqual({ state: 'needs_scan', error: '二维码过期了，换一张。' });
  });

  it('还在加载时连点两次扫码只连一条，点了断开就不连', async () => {
    const { wa, adapter, states } = await boot();
    await Promise.all([adapter.login?.(), adapter.login?.()]);
    await until(() => wa.sockets.length > 0);
    await tick();
    expect(wa.sockets).toHaveLength(1);
    await adapter.login?.();
    await adapter.logout?.();
    await tick();
    expect(wa.sockets).toHaveLength(1);
    expect(states.at(-1)).toEqual({ state: 'off' });
  });

  it('手机一扫上就改报在连，不停在用过的二维码上', async () => {
    const { wa, adapter, states } = await boot();
    await adapter.login?.();
    await until(() => wa.sockets.length === 1);
    wa.qr();
    expect(states.at(-1)).toMatchObject({ state: 'needs_scan', qr: 'fake-wa-qr' });
    // 只到扫上这一步：配对后的重连还没来。
    wa.sockets[0]?.ev.emit('connection.update', { isNewLogin: true, qr: undefined });
    expect(states.at(-1)).toEqual({ state: 'connecting' });
  });

  it('扫上要经过一次 515 重连：新连接上才绑主人，在自己的聊天里说一句「连上了」，普通重连不再说', async () => {
    const { wa, adapter, owners, states, received } = await boot();
    await adapter.login?.();
    await until(() => wa.sockets.length === 1);
    wa.scan();
    await until(() => wa.sockets.length === 2 && states.at(-1)?.state === 'connected');
    expect(owners).toEqual([expect.objectContaining({ id: JID, chatId: JID })]);
    await until(() => wa.sent.length === 1);
    expect(wa.sent).toEqual([{ to: JID, text: '连上了。以后在这个聊天里跟我说就行。' }]);
    wa.close(515);
    await until(() => wa.sockets.length === 3);
    wa.open();
    await tick();
    expect(wa.sent).toHaveLength(1);
    expect(received).toEqual([]);
  });

  it('元没连着时主人说的话，连上后补收', async () => {
    const { wa, received } = await scanned();
    wa.push({ conversation: '离线时说的' }, 'append');
    await until(() => received.length === 1);
    expect(received[0]?.text).toBe('离线时说的');
  });

  it('带说明的文件、限时消息读得出字；手机对钥匙的消息不算话', async () => {
    const { wa, received } = await scanned();
    wa.push({ protocolMessage: { type: 6 } });
    wa.push({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a.pdf', caption: '看看这个' } } } });
    await until(() => received.length === 1);
    wa.push({ ephemeralMessage: { message: { extendedTextMessage: { text: '限时的话' } } } });
    await until(() => received.length === 2);
    await tick();
    expect(received.map((m) => [m.text, m.files.length])).toEqual([['看看这个', 1], ['限时的话', 0]]);
    expect(received[0]?.files[0]).toMatch(/a\.pdf$/);
  });

  it('自聊里主人的话进来；自己发出去的回流两遍都不算', async () => {
    const { wa, adapter, received } = await scanned();
    wa.pushText('你好');
    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({ channel: 'whatsapp', sender: JID, chatId: JID, text: '你好', files: [] });
    await adapter.send({ chatId: JID }, { kind: 'text', text: '收到' });
    await tick();
    expect(wa.sent).toEqual([{ to: JID, text: '收到' }]);
    expect(received).toHaveLength(1);
  });

  it('回应：sendMessage 带 react，指向主人那条；回流的 reactionMessage 不算主人的话', async () => {
    const { wa, adapter, received } = await scanned();
    await adapter.react?.({ chatId: JID }, 'in-9', '❤️');
    await new Promise(r => setTimeout(r, 30));
    expect(wa.sent).toEqual([{ to: JID, react: { text: '❤️', key: { remoteJid: JID, fromMe: true, id: 'in-9' } } }]);
    expect(received).toEqual([]);
    // 主人在手机上自己点的表情（不是我们发的）也不是一句话
    wa.pushReaction('👍', 'in-1');
    wa.pushText('后面一句');
    await until(() => received.length === 1);
    expect(received[0]?.text).toBe('后面一句');
  });

  it('收文件进 inbox；发文件走 document', async () => {
    const { wa, adapter, received, dir } = await scanned();
    wa.pushDocument('报告.pdf', Buffer.from('pdf-bytes'));
    await until(() => received.length === 1);
    expect(readFileSync(received[0]?.files[0] ?? '', 'utf8')).toBe('pdf-bytes');
    const path = join(dir, 'out.txt'); writeFileSync(path, 'hello');
    await adapter.send({ chatId: JID }, { kind: 'file', path, name: 'out.txt' });
    expect(wa.sent.at(-1)).toMatchObject({ fileName: 'out.txt', bytes: Buffer.from('hello') });
  });

  it('配对后的 515 直接重连，不算掉线；手机上登出清凭据进 needs_scan', async () => {
    const { wa, states, dir } = await scanned();
    wa.close(515);
    await until(() => wa.sockets.length === 2);
    expect(states.at(-1)?.state).toBe('connected');
    wa.open();
    wa.close(401);
    await until(() => states.at(-1)?.state === 'needs_scan');
    expect(states.at(-1)?.error).toContain('重新扫码');
    expect(existsSync(join(dir, 'creds.json'))).toBe(false);
  });

  it('已登录重启直接连上，不重绑主人', async () => {
    const first = await scanned();
    await first.adapter.stop();
    const wa = fakeWhatsapp();
    const owners: unknown[] = [];
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
    stop = () => adapter.stop();
    const sink = { ...first.sink, bindOwner: (o: unknown) => { owners.push(o); } };
    const states: string[] = [];
    sink.setState = (p) => { states.push(p.state); };
    await adapter.start(sink);
    expect(states).toEqual(['connecting']);
    wa.open();
    await until(() => states.at(-1) === 'connected');
    await tick();
    expect(owners).toEqual([]);
    expect(wa.sent).toEqual([]);
  });

  it('登录着却没有主人（扫上那一下元停了）：连上时补绑', async () => {
    const first = await scanned();
    await first.adapter.stop();
    const wa = fakeWhatsapp();
    const owners: unknown[] = [];
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
    stop = () => adapter.stop();
    await adapter.start({ ...first.sink, isOwner: () => false, bindOwner: (o) => { owners.push(o); } });
    wa.open();
    await until(() => owners.length === 1);
    expect(owners).toEqual([expect.objectContaining({ id: JID, chatId: JID })]);
  });

  it('断网时断开：本机登录照样清掉、报 off、日志留原因，之后也不自己连回来', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { wa, adapter, states, dir } = await scanned();
    wa.offline();
    const built = wa.sockets.length;
    wa.close(428);
    expect(states.at(-1)?.state).toBe('disconnected');
    await adapter.logout?.();
    expect(states.at(-1)).toEqual({ state: 'off' });
    expect(existsSync(join(dir, 'creds.json'))).toBe(false);
    expect(errors.mock.calls.flat().join(' ')).toContain('Connection Closed');
    // 掉线后第一次重连等 1 秒。
    await new Promise(r => setTimeout(r, 1300));
    expect(wa.sockets).toHaveLength(built);
    expect(states.at(-1)).toEqual({ state: 'off' });
    errors.mockRestore();
  });

  async function loggingIn(latestVersion: () => Promise<[number, number, number]>) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const wa = fakeWhatsapp();
    const s = fakeSink();
    const adapter = createWhatsapp({ proxy: 'http://127.0.0.1:1', socket: wa.factory, download: wa.download, latestVersion });
    stop = () => adapter.stop();
    await adapter.start(s.sink);
    await adapter.login?.();
    await until(() => wa.sockets.length === 1);
    return { wa, ...s };
  }

  it('版本号太旧被拒（405）：换新版本号再连，出得了码', async () => {
    const { wa, states } = await loggingIn(async () => [2, 3000, 9]);
    wa.close(405);
    await until(() => wa.sockets.length === 2);
    expect(wa.sockets[1]?.version).toBe('2.3000.9');
    expect(wa.sockets[0]?.version).not.toBe('2.3000.9');
    wa.qr();
    expect(states.at(-1)).toEqual({ state: 'needs_scan', qr: 'fake-wa-qr' });
  });

  it('405 换了新版本号还被拒：说没有更新的可换，不提代理，不接着撞', async () => {
    const { wa, states } = await loggingIn(async () => [2, 3000, 9]);
    wa.close(405);
    await until(() => wa.sockets.length === 2);
    wa.close(405);
    await until(() => states.at(-1)?.state === 'off');
    expect(states.at(-1)).toEqual({ state: 'off', error: 'WhatsApp 不认元用的版本号，暂时没有更新的可换。' });
    await tick(100);
    expect(wa.sockets).toHaveLength(2);
  });

  it('405 又取不到版本号：说新的没取到，不提代理，不接着撞', async () => {
    const { wa, states } = await loggingIn(async () => { throw new Error('timeout of 8000ms exceeded'); });
    wa.close(405);
    await until(() => states.at(-1)?.state === 'off');
    expect(states.at(-1)).toEqual({ state: 'off', error: 'WhatsApp 不认元用的版本号，新的没取到。' });
    await tick(100);
    expect(wa.sockets).toHaveLength(1);
  });

  it('登录着遇到 405 又没有更新版本：说真原因，不按几秒一趟地重连', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = await scanned();
    await first.adapter.stop();
    const wa = fakeWhatsapp();
    // 回的就是元正在用的那个版本号：没有更新的。
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download,
      latestVersion: async () => String(wa.sockets[0]?.version).split('.').map(Number) as [number, number, number] });
    stop = () => adapter.stop();
    await adapter.start(first.sink);
    wa.close(405);
    await until(() => first.states.at(-1)?.state === 'disconnected');
    expect(first.states.at(-1)).toEqual({ state: 'disconnected', error: 'WhatsApp 不认元用的版本号，暂时没有更新的可换。' });
    // 平常掉线 1 秒后就重连。
    await tick(1300);
    expect(wa.sockets).toHaveLength(1);
  });
});
