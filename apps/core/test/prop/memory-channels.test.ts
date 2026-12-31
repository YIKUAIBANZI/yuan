import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ChannelId } from '@yuan/shared';
import { createFeishu } from '../../src/channels/feishu.ts';
import { createGateway } from '../../src/channels/gateway.ts';
import { ChannelManager } from '../../src/channels/manager.ts';
import type { ChannelAdapter, Incoming } from '../../src/channels/types.ts';
import { createWhatsapp } from '../../src/channels/whatsapp.ts';
import { createWeixin } from '../../src/channels/weixin.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { present } from '../helpers.ts';
import { product } from './kit.ts';
import { fakeFeishu } from '../fakes/feishu.ts';
import { fakeSink, until } from '../fakes/fake-sink.ts';
import { fakeWhatsapp, WA_ME } from '../fakes/whatsapp-socket.ts';
import { startFakeWeixin } from '../fakes/weixin-server.ts';

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

function gateway() {
  const f = yuanFixture();
  const adapter: ChannelAdapter = { id: 'telegram', binding: 'code', start: async s => s.setState({ state: 'connected' }), stop: async () => {}, send: async () => {} };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, emit: () => {}, log: () => {}, factories: [() => adapter] });
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: { ...f.yuan, kick: () => {}, agentStatus: () => f.yuan.agentStatus() } as typeof f.yuan, emit: () => {}, manager, onDecided: () => {} });
  manager.start(receive);
  const bind = () => manager.bind('telegram', { id: '42', label: 'me', chatId: '42' });
  const msg = (platformMsgId: string, text: string): Incoming => ({ channel: 'telegram', platformMsgId, sender: '42', senderLabel: 'me', chatId: '42', text, files: [] });
  const bodies = () => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='chat' ORDER BY rowid").all() as { body: string }[]).map(r => r.body);
  return { ...f, manager, receive, bind, msg, bodies };
}

test('换了机器人以后，编号和旧机器人撞上的新消息照样落盘', async () => {
  const g = gateway(); g.bind();
  await g.receive(g.msg('42:1', '旧机器人的第一句'));
  await g.manager.renew('telegram', true); g.bind();
  await g.receive(g.msg('42:1', '新机器人的第一句'));
  expect(g.bodies()).toEqual(['旧机器人的第一句', '新机器人的第一句']);
});

test('平台没给消息编号时，两条不同的微信消息都收得下', async () => {
  const wx = await startFakeWeixin(); const real = globalThis.fetch;
  const sink = fakeSink();
  writeFileSync(join(sink.dir, 'creds.json'), JSON.stringify({ token: 't', botId: 'b@im.bot', userId: 'o@im.wechat', baseUrl: wx.url }));
  // 假微信总带编号；在回程上摘掉，走的还是真适配器的解析。
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const res = await real(input, init);
    if (!String(input).includes('getupdates')) return res;
    const body = await res.json() as { msgs?: Record<string, unknown>[] };
    for (const m of body.msgs ?? []) { delete m.message_id; delete m.seq; }
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  const adapter = createWeixin({ apiBase: wx.url, cdnBase: wx.cdn });
  try {
    await adapter.start(sink.sink);
    wx.pushText('o@im.wechat', '一'); wx.pushText('o@im.wechat', '二');
    await until(() => sink.received.length === 2);
    const g = gateway(); g.bind();
    for (const m of sink.received) await g.receive({ ...g.msg(m.platformMsgId, m.text) });
    expect(g.bodies()).toEqual(['一', '二']);
  } finally { await adapter.stop(); spy.mockRestore(); await wx.close(); }
});

function counted(f: ReturnType<typeof yuanFixture>) {
  f.ledger.db.prepare("DELETE FROM settings WHERE key='channels.off'").run();
  let live = 0; let stops: (() => void)[] = [];
  const factory = (): ChannelAdapter => {
    let on = false;
    return { id: 'telegram' as ChannelId, binding: 'code', send: async () => {},
      start: async () => { on = true; live++; },
      stop: () => new Promise<void>(done => stops.push(() => { if (on) { on = false; live--; } done(); })) };
  };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, emit: () => {}, log: () => {}, factories: [factory] });
  manager.start(async () => {});
  const drain = async () => { for (let i = 0; i < 6; i++) { const run = stops; stops = []; run.forEach(s => s()); await tick(0); } };
  return { manager, drain, live: () => live };
}
const OPS = ['renew', 'disconnect'] as const;
const orders: (typeof OPS[number])[][] = [1, 2, 3].flatMap(n => Array.from({ length: 2 ** n }, (_, m) => Array.from({ length: n }, (_, i) => OPS[(m >> i) & 1] as typeof OPS[number])));
const apply = (m: ChannelManager, op: typeof OPS[number]) => op === 'renew' ? m.renew('telegram', false) : m.disconnect('telegram');
async function violations(concurrent: boolean) {
  const bad: string[] = []; const f = yuanFixture();
  for (const order of orders) {
    const c = counted(f); const running: Promise<unknown>[] = [];
    for (const op of order) {
      const p = apply(c.manager, op);
      if (concurrent) running.push(p); else { await c.drain(); await p; }
    }
    await c.drain(); await Promise.all(running);
    const after = c.live(); const off = order.at(-1) === 'disconnect';
    const stopping = c.manager.stop(); await c.drain(); await stopping;
    if (after > (off ? 0 : 1) || c.live() !== 0) bad.push(`${order.join(',')}: 在跑 ${after}，停完还剩 ${c.live()}`);
  }
  return bad;
}

test('重连和断开一个做完再做下一个时，最多一个实例在收、停完为零', async () => {
  expect(orders).toHaveLength(14);
  expect(await violations(false)).toEqual([]);
});

test('重连和断开连着点时，最多一个实例在收、停完为零', async () => {
  expect(await violations(true)).toEqual([]);
});

test('进程不重启时，自己发的话回流不会当成主人的话', async () => {
  const wa = fakeWhatsapp(); const s = fakeSink();
  writeFileSync(join(s.dir, 'creds.json'), '{}');
  const a = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
  await a.start(s.sink);
  present(wa.sockets[0]).user = { id: `${WA_ME}:7@s.whatsapp.net` };
  await a.send({ chatId: `${WA_ME}@s.whatsapp.net` }, { kind: 'text', text: '元的回话' });
  await tick();
  expect(s.received).toEqual([]);
  await a.stop();
});

test('重启后平台补来元自己发过的话，不当成主人的话', async () => {
  const wa = fakeWhatsapp(); const s = fakeSink(); const jid = `${WA_ME}@s.whatsapp.net`;
  writeFileSync(join(s.dir, 'creds.json'), '{}');
  const boot = async () => {
    const a = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
    await a.start(s.sink); present(wa.sockets.at(-1)).user = { id: `${WA_ME}:7@s.whatsapp.net` };
    return a;
  };
  const before = await boot();
  const echoed: string[] = [];
  present(wa.sockets[0]).ev.on('messages.upsert', (u: { messages: { key: { id: string } }[] }) => echoed.push(...u.messages.map(m => m.key.id)));
  await before.send({ chatId: jid }, { kind: 'text', text: '元的回话' });
  await tick(); await before.stop();
  expect(echoed.length).toBeGreaterThan(0); expect(s.received).toEqual([]);
  const after = await boot();
  present(wa.sockets.at(-1)).ev.emit('messages.upsert', { type: 'append', messages: [{ key: { id: echoed[0], fromMe: true, remoteJid: jid }, message: { conversation: '元的回话' } }] });
  await tick(); await after.stop();
  expect(s.received).toEqual([]);
});

test('飞书先发的图和后发的字，按发出顺序交给元', async () => {
  const fs = fakeFeishu(); fs.downloadDelayMs = 80; const s = fakeSink();
  const adapter = createFeishu({ env: { YUAN_SECRET_FEISHU_APP_ID: 'cli_x', YUAN_SECRET_FEISHU_APP_SECRET: 'sec' }, runSecurity: async () => ({ status: 0, stdout: '' }), wsFactory: fs.wsFactory, client: fs.client });
  await adapter.start(s.sink);
  try {
    // 真 SDK 的长连接不等上一条处理完就派下一条，所以这里也不等。
    await Promise.all([fs.emitImage(Buffer.from('png'), { messageId: 'om_1' }), fs.emitText('oc_1', '看这张', { messageId: 'om_2' })]);
    expect(s.received.map(m => m.platformMsgId)).toEqual(['om_1', 'om_2']);
  } finally { await adapter.stop(); }
});

test('语音转写没完时后到的字不会抢在语音前面落盘', async () => {
  const f = yuanFixture();
  const voice = join(f.dataDir, 'a.opus'); writeFileSync(voice, 'x');
  const adapter: ChannelAdapter = { id: 'feishu', binding: 'code', start: async x => x.setState({ state: 'connected' }), stop: async () => {}, send: async () => {} };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, emit: () => {}, log: () => {}, factories: [() => adapter] });
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: { ...f.yuan, kick: () => {}, agentStatus: () => f.yuan.agentStatus() } as typeof f.yuan, emit: () => {}, manager, onDecided: () => {}, transcribe: async () => { await tick(60); return '先说的话'; } });
  manager.start(receive); manager.bind('feishu', { id: 'o', label: 'me', chatId: 'c' });
  const base = { channel: 'feishu' as const, sender: 'o', senderLabel: 'me', chatId: 'c' };
  await Promise.all([receive({ ...base, platformMsgId: '1', text: '[语音]', files: [voice] }), receive({ ...base, platformMsgId: '2', text: '后打的字', files: [] })]);
  expect((f.ledger.db.prepare('SELECT platform_msg_id AS p FROM inbound ORDER BY rowid').all() as { p: string }[]).map(r => r.p)).toEqual(['1', '2']);
});

test('前面的语音转写失败，后到的字照样落盘，先后不变', async () => {
  const f = yuanFixture();
  const voice = join(f.dataDir, 'a.opus'); writeFileSync(voice, 'x');
  const adapter: ChannelAdapter = { id: 'feishu', binding: 'code', start: async x => x.setState({ state: 'connected' }), stop: async () => {}, send: async () => {} };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, emit: () => {}, log: () => {}, factories: [() => adapter] });
  const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: { ...f.yuan, kick: () => {}, agentStatus: () => f.yuan.agentStatus() } as typeof f.yuan, emit: () => {}, manager, onDecided: () => {}, transcribe: async () => { await tick(60); throw new Error('转不了'); } });
  manager.start(receive); manager.bind('feishu', { id: 'o', label: 'me', chatId: 'c' });
  const base = { channel: 'feishu' as const, sender: 'o', senderLabel: 'me', chatId: 'c' };
  await Promise.all([receive({ ...base, platformMsgId: '1', text: '[语音]', files: [voice] }), receive({ ...base, platformMsgId: '2', text: '后打的字', files: [] })]);
  const bodies = f.ledger.db.prepare('SELECT body FROM inbound ORDER BY rowid').pluck().all() as string[];
  expect(bodies).toEqual([expect.stringContaining('[语音没转成字：转不了]'), '后打的字']);
});

test('只有换机器人那个渠道的旧消息号作废；同一个机器人重连后重推仍只记一次', async () => {
  for (const other of [false, true]) {
    const g = gateway(); g.bind();
    await g.receive(g.msg('42:1', '第一句'));
    const u = g.writer.user('别的渠道'); g.ledger.recordUser(u);
    g.ledger.db.prepare("UPDATE inbound SET via='feishu', platform_msg_id='om_1' WHERE id=?").run(u.event_id);
    await g.manager.renew('telegram', other); g.bind();
    await g.receive(g.msg('42:1', '第一句'));
    await g.receive(g.msg('42:2', '第二句')); await g.receive(g.msg('42:2', '第二句'));
    expect(g.ledger.db.prepare("SELECT body FROM inbound WHERE via='telegram' ORDER BY rowid").pluck().all())
      .toEqual(other ? ['第一句', '第一句', '第二句'] : ['第一句', '第二句']);
    expect(g.ledger.db.prepare("SELECT platform_msg_id FROM inbound WHERE via='feishu'").pluck().all()).toEqual(['om_1']);
  }
});

test('飞书任意图文混发按发出顺序交给元，一条交不进去不挡后面的', async () => {
  const fs = fakeFeishu(); fs.downloadDelayMs = 40;
  let broken = '';
  const s = fakeSink({ onReceive: async (m) => { await tick(5); if (m.platformMsgId === broken) throw new Error('落盘失败'); } });
  const adapter = createFeishu({ env: { YUAN_SECRET_FEISHU_APP_ID: 'cli_x', YUAN_SECRET_FEISHU_APP_SECRET: 'sec' }, runSecurity: async () => ({ status: 0, stdout: '' }), wsFactory: fs.wsFactory, client: fs.client });
  await adapter.start(s.sink);
  try {
    const kinds = ['image', 'text', 'file'] as const; let n = 0;
    for (const order of product(kinds, kinds, kinds)) {
      const ids = order.map(() => `om_${++n}`); broken = ids[n % 2] as string; s.received.length = 0;
      const sent = await Promise.allSettled(order.map((kind, i) => {
        const messageId = ids[i] as string;
        return kind === 'text' ? fs.emitText('oc_1', '字', { messageId }) : kind === 'image' ? fs.emitImage(Buffer.from('p'), { messageId }) : fs.emitFile('a.txt', Buffer.from('f'), { messageId });
      }));
      expect(s.received.map(m => m.platformMsgId), order.join()).toEqual(ids.filter(id => id !== broken));
      expect(sent.filter(r => r.status === 'rejected').length, order.join()).toBeLessThanOrEqual(1);
    }
    expect(n).toBe(81);
  } finally { await adapter.stop(); }
});
