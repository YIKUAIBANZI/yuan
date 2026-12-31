/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WAMessage } from 'baileys';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGateway } from '../../src/channels/gateway.ts';
import type { ChannelManager } from '../../src/channels/manager.ts';
import type { StatePatch } from '../../src/channels/types.ts';
import { createWhatsapp } from '../../src/channels/whatsapp.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { fakeSink, until } from '../fakes/fake-sink.ts';
import { fakeWhatsapp, WA_ME } from '../fakes/whatsapp-socket.ts';
import { everyOne, forAll, product } from './kit.ts';

// 重连前的等待记下来，不真等。
const waits = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', () => ({ setTimeout: async (ms: number) => { waits.push(ms); } }));
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const JID = `${WA_ME}@s.whatsapp.net`;
const rest = (ms = 1) => new Promise((r) => setTimeout(r, ms));
type Wa = ReturnType<typeof fakeWhatsapp>;
function loggedIn() {
  const s = fakeSink();
  writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ me: { id: `${WA_ME}:7@s.whatsapp.net` } }));
  return s;
}
const upsert = (wa: Wa, messages: unknown[], type = 'notify') => wa.sockets.at(-1)!.ev.emit('messages.upsert', { type, messages });

it('自己发出去的话、文件、表情，回流几遍、什么顺序，都不当作主人来话', async () => {
  let replays = 0;
  let owner = 0;
  await forAll((d) => d.list(() => ({ op: d.pick(['text', 'file', 'react', 'owner', 'replay', 'replay'] as const), n: d.int(0, 9), type: d.pick(['notify', 'append']) }), 1, 10), async (ops) => {
    const wa = fakeWhatsapp();
    const s = loggedIn();
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: wa.download });
    await adapter.start(s.sink);
    const echoes: unknown[] = [];
    wa.sockets[0]!.ev.on('messages.upsert', ({ messages }: { messages: WAMessage[] }) => { for (const m of messages) if (!m.key.id?.startsWith('in-')) echoes.push(m); });
    const doc = join(s.dir, 'd.txt'); writeFileSync(doc, 'x');
    const said: string[] = [];
    for (const [i, { op, n, type }] of ops.entries()) {
      if (op === 'text') await adapter.send({ chatId: JID }, { kind: 'text', text: `元 ${i}` });
      else if (op === 'file') await adapter.send({ chatId: JID }, { kind: 'file', path: doc, name: `f${i}` });
      else if (op === 'react') await adapter.react!({ chatId: JID }, 'x', '👍');
      else if (op === 'owner') { said.push(`主人 ${i}`); wa.pushText(`主人 ${i}`); }
      else if (echoes.length) { replays++; upsert(wa, [echoes[n % echoes.length]], type); }
      if (n % 3 === 0) await rest(n);
    }
    // 假套接字 5 毫秒内把回流送完。
    await rest(8);
    for (const echo of [...new Set(echoes)]) upsert(wa, [echo]);
    await rest(2);
    owner += said.length;
    expect(s.received.map((m) => m.text)).toEqual(said);
    await adapter.stop();
  }, { runs: 30 });
  expect(replays).toBeGreaterThan(15);
  expect(owner).toBeGreaterThan(15);
});

const SHAPES = ['text', 'extended', 'image', 'wrappedDoc', 'ephemeral', 'audio', 'protocol', 'reaction', 'stranger', 'redeliver'] as const;

it('任意批次的消息里，主人的每条话按发出的顺序恰好落账一次', async () => {
  const f = yuanFixture();
  const manager = { binding: () => ({ owner_id: JID, chat_id: JID, context_token: null }), refresh: () => {} } as unknown as ChannelManager;
  const gateway = createGateway({ ledger: f.ledger, writer: f.writer, yuan: { ...f.yuan, kick: () => {} } as never, emit: () => {}, manager, onDecided: () => {} });
  let run = 0;
  let slowBeforeFast = 0;
  let again = 0;
  await forAll((d) => d.list(() => d.list(() => ({ shape: d.pick(SHAPES), slow: d.int(0, 6), n: d.int(0, 9) }), 1, 4), 1, 4), async (batches) => {
    const prefix = `g${++run}-`;
    const wa = fakeWhatsapp();
    const s = loggedIn();
    const slow = new Map<string, number>();
    let delivered = 0;
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, download: async (m) => { await rest(slow.get(m.key.id!) ?? 0); return Buffer.from('x'); } });
    await adapter.start({ ...s.sink, receive: async (m) => { await gateway(m); delivered++; } });
    const sent: unknown[] = [];
    const want: string[] = [];
    let expected = 0;
    let lastSlow = 0;
    for (const [b, batch] of batches.entries()) {
      const messages = batch.map(({ shape, slow: ms, n }, i) => {
        const id = `${prefix}${b}-${i}`;
        const text = `话 ${id}`;
        const message = shape === 'text' ? { conversation: text } : shape === 'extended' ? { extendedTextMessage: { text } }
          : shape === 'image' ? { imageMessage: { caption: text } } : shape === 'wrappedDoc' ? { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a', caption: text } } } }
          : shape === 'ephemeral' ? { ephemeralMessage: { message: { conversation: text } } } : shape === 'audio' ? { audioMessage: {} }
          : shape === 'protocol' ? { protocolMessage: { type: 6 } } : shape === 'reaction' ? { reactionMessage: { text: '👍' } } : { conversation: text };
        if (shape === 'redeliver' && sent.length) { again++; return sent[n % sent.length]; }
        const m = { key: { id, fromMe: shape !== 'stranger', remoteJid: JID }, message };
        if (['text', 'extended', 'image', 'wrappedDoc', 'ephemeral', 'audio', 'redeliver'].includes(shape)) {
          sent.push(m);
          want.push(id);
          const wait = ['image', 'wrappedDoc', 'audio'].includes(shape) ? ms : 0;
          slow.set(id, wait);
          if (lastSlow > wait) slowBeforeFast++;
          lastSlow = wait;
        }
        return m;
      });
      expected += messages.filter((m) => { const x = m as WAMessage; return x.key.fromMe && !x.message!.protocolMessage && !x.message!.reactionMessage; }).length;
      upsert(wa, messages, b % 2 ? 'append' : 'notify');
    }
    await until(() => delivered >= expected).catch(() => {});
    await rest(8);
    const rows = f.ledger.db.prepare('SELECT platform_msg_id p FROM inbound WHERE platform_msg_id LIKE ? ORDER BY rowid').all(`${prefix}%`) as { p: string }[];
    expect(rows.map((r) => r.p)).toEqual(want);
    await adapter.stop();
  }, { runs: 30 });
  expect(slowBeforeFast).toBeGreaterThan(20);
  expect(again).toBeGreaterThan(5);
});

it('版本被拒时拿到新版本就换上立刻重连；没有更新的就隔很久才再撞', async () => {
  const seen = { switched: 0, same: 0, failed: 0 };
  await forAll((d) => d.list(() => d.pick(['newer', 'same', 'throw'] as const), 1, 8), async (script) => {
    const wa = fakeWhatsapp();
    const s = loggedIn();
    let current = '';
    let next: (typeof script)[number] = 'same';
    let minor = 0;
    const adapter = createWhatsapp({ proxy: null, socket: wa.factory, latestVersion: async () => {
      if (next === 'throw') throw new Error('取不到');
      return (next === 'same' ? current.split('.').map(Number) : [9, 9, ++minor]) as [number, number, number];
    } });
    await adapter.start(s.sink);
    for (next of script) {
      current = wa.sockets.at(-1)!.version;
      const n = wa.sockets.length;
      waits.length = 0;
      wa.close(405);
      await until(() => wa.sockets.length > n);
      if (next === 'newer') { seen.switched++; expect([wa.sockets.at(-1)!.version, waits]).toEqual([`9.9.${minor}`, []]); }
      else {
        expect(wa.sockets.at(-1)!.version).toBe(current);
        if (next === 'same') { seen.same++; expect(waits).toHaveLength(1); expect(waits[0]).toBeGreaterThanOrEqual(60_000); }
        // 取版本没取成：说不准有没有新的，照平常退避。
        else { seen.failed++; expect(waits).toHaveLength(1); expect(waits[0]).toBeGreaterThanOrEqual(1000); }
      }
    }
    await adapter.stop();
  }, { runs: 25 });
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(15);
});

it('扫上之后任意的断开、重启，最后连上时扫码的号一定是主人', async () => {
  const seen = { restarted: 0, restartedBeforeOpen: 0, rescanned: 0 };
  await forAll((d) => ({ stale: d.bool(), events: d.list(() => d.pick([515, 408, 428, 'restart', 'open'] as const), 0, 7) }), async ({ stale, events }) => {
    const wa = fakeWhatsapp();
    const s = fakeSink();
    // 之前可能绑过别的号。
    let owner = stale ? 'old@s.whatsapp.net' : '';
    const sink = { ...s.sink, isOwner: (id: string) => owner === id, bindOwner: (o: { id: string }) => { owner = o.id; }, setState: () => {} };
    const make = async () => { const a = createWhatsapp({ proxy: null, socket: wa.factory }); await a.start(sink); return a; };
    let adapter = await make();
    await adapter.login!();
    await until(() => wa.sockets.length === 1);
    const socket = wa.sockets[0]!;
    socket.auth.creds.me = { id: `${WA_ME}:7@s.whatsapp.net` };
    socket.user = { id: `${WA_ME}:7@s.whatsapp.net` };
    socket.ev.emit('creds.update', {});
    await until(() => existsSync(join(s.dir, 'creds.json')));
    socket.ev.emit('connection.update', { isNewLogin: true });
    let opened = false;
    for (const e of [515, ...events, 'open'] as const) {
      const n = wa.sockets.length;
      if (e === 'open') { wa.open(); opened = true; }
      else if (e === 'restart') { seen.restarted++; if (!opened) seen.restartedBeforeOpen++; await adapter.stop(); adapter = await make(); await until(() => wa.sockets.length > n); }
      else { wa.close(e); await until(() => wa.sockets.length > n); }
    }
    if (stale) seen.rescanned++;
    expect(owner).toBe(JID);
    await adapter.stop();
  }, { runs: 35 });
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(10);
});

it('登出时不管 WhatsApp 那头通不通，本机登录态清干净、状态是未连接', async () => {
  const domain = [...product([true, false], ['ok', 'throw', 'throwLater', 'noSocket'] as const, [[], ['session-a.json'], ['pre-key-1.json', 'app-state'], ['session-a.json', 'sender-key.json']])];
  const results: { key: unknown; left: string[]; state?: StatePatch }[] = [];
  for (const [connected, how, extra] of domain) {
    const wa = fakeWhatsapp();
    const s = fakeSink();
    if (connected) writeFileSync(join(s.dir, 'creds.json'), JSON.stringify({ me: { id: `${WA_ME}:7@s.whatsapp.net` } }));
    const adapter = createWhatsapp({ proxy: null, socket: (config) => {
      const sock = wa.factory(config);
      if (how === 'throw') sock.logout = () => Promise.reject(new Error('Connection Closed'));
      if (how === 'throwLater') sock.logout = () => new Promise((_, no) => setTimeout(() => no(new Error('超时')), 2));
      return sock;
    } });
    await adapter.start(s.sink);
    if (how === 'noSocket') await adapter.stop();
    for (const name of extra) { if (name === 'app-state') mkdirSync(join(s.dir, name), { recursive: true }); else writeFileSync(join(s.dir, name), 'k'); }
    await adapter.logout!();
    results.push({ key: [connected, how, extra], left: readdirSync(s.dir), state: s.states.at(-1) });
    await adapter.stop();
  }
  expect(everyOne(results, (r) => expect([r.left, r.state]).toEqual([[], { state: 'off' }]))).toBe(32);
});
