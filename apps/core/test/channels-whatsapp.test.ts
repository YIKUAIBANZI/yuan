import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWhatsapp } from '../src/channels/whatsapp.ts';
import { fakeWhatsapp, WA_ME } from './fakes/whatsapp-socket.ts';
import { fakeSink, until } from './fakes/fake-sink.ts';

const JID = `${WA_ME}@s.whatsapp.net`;
let stop: (() => Promise<void>) | undefined;
afterEach(async () => { await stop?.(); stop = undefined; });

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
  await until(() => b.states.at(-1)?.state === 'connected' && existsSync(join(b.dir, 'creds.json')));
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

  it('自聊里主人的话进来；自己发出去的回流不算', async () => {
    const { wa, adapter, received } = await scanned();
    wa.pushText('你好');
    await until(() => received.length === 1);
    expect(received[0]).toMatchObject({ channel: 'whatsapp', sender: JID, chatId: JID, text: '你好', files: [] });
    await adapter.send({ chatId: JID }, { kind: 'text', text: '收到' });
    await new Promise(r => setTimeout(r, 20));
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
    expect(owners).toEqual([]);
  });
});
