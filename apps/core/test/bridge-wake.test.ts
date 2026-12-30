import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import { bridgePath } from '../src/agent-bridge/desk.ts';
import { openMailbox } from '../src/agent-bridge/mailbox.ts';
import { deliver, dispatchMail, type Transport } from '../src/agent-bridge/transport.ts';
import { serveEvents } from '../src/agent-bridge/event-server.ts';
import { wake, type Post } from '../src/agent-bridge/wake.ts';
import type { Delivery } from '../src/agent-bridge/delivery.ts';

type Store = ReturnType<typeof openMailbox>;
const DAY = 24 * 60 * 60_000;
const URL_A = 'https://chatgpt.com/hook/a';
const URL_B = 'https://chatgpt.com/hook/b';
const secret = () => 'whsec_' + randomBytes(32).toString('base64');
const root = () => mkdtempSync(join(tmpdir(), 'yuan-wake-'));
const path = () => bridgePath(root());
function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error('missing test fixture');
  return value;
}
const addresses = { dots: 'bot@dotmail.com', muse: 'bot@muse.ai' } as const;
function pair(store: Store, p: 'dots' | 'muse' = 'dots') {
  const q = store.delivery;
  q.start({ provider: p, address: addresses[p] });
  const probe = required(q.active(p));
  q.phase(probe.message_id, 'queued', 'sent');
  expect(q.finish(p, probe.token, probe.text)).toBe(true);
}
const say = (store: Store, text: string, p: 'dots' | 'muse' = 'dots') =>
  store.bind(p).send({ kind: 'message', channel: 'default', text, idempotency_key: text }).message_id;
const subscribed = (store: Store, expires = Date.now() + DAY) => {
  const sub = { id: 'sub_test', url: URL_A, secret: secret(), expires };
  store.delivery.saveSubscription(sub);
  return sub;
};
type Call = { url: string; headers: Record<string, string>; body: string };
function fakes(options: { post?: Post; ready?: () => boolean } = {}) {
  const events: Call[] = [], mails: Delivery[] = [], warns: string[] = [];
  const io: Transport = {
    ready: options.ready ?? (() => true),
    relay: async () => ({}),
    files: async () => [],
    warn: text => { warns.push(text); },
    send: async item => { mails.push(item); },
    wake: (sub, item) => wake(sub, item, async (url, headers, body) => {
      events.push({ url, headers, body });
      return options.post ? options.post(url, headers, body) : '';
    }),
  };
  return { io, events, mails, warns };
}
// history 的返回类型里没写 phase，实际带着。
const row = (store: Store, id: string) =>
  required(store.history('dots').find(m => m.message_id === id)) as ReturnType<Store['history']>[number] & { phase: string };

test('有订阅：Gmail 没就绪也只发事件叫醒；小 d 经真实 stdio 取信、回信，看板走 woken → read → done', async () => {
  const dir = root();
  const file = bridgePath(dir);
  const store = openMailbox(file);
  // 中继用本机替身：一律 404，等于这条消息没开传文件的口子。
  const relay = createServer((_, res) => { res.writeHead(404).end(); });
  await new Promise<void>(done => relay.listen(0, '127.0.0.1', done));
  const client = new Client({ name: 'wake-test', version: '1' });
  const wire: unknown[] = [];
  try {
    pair(store);
    const sub = subscribed(store);
    const id = say(store, '帮我查一下');
    const { io, events, mails, warns } = fakes({ ready: () => false });
    await dispatchMail(dir, io);
    await dispatchMail(dir, io);
    expect(events).toHaveLength(1);
    expect(mails).toEqual([]);
    expect(warns).toEqual([]);
    expect(row(store, id).phase).toBe('woken');

    const call = required(events[0]);
    expect(call.url).toBe(URL_A);
    expect(call.headers['X-MCP-Subscription-Id']).toBe(sub.id);
    const signature = createHmac('sha256', Buffer.from(sub.secret.slice(6), 'base64'))
      .update([call.headers['webhook-id'], call.headers['webhook-timestamp'], call.body].join('.')).digest('base64');
    expect(call.headers['webhook-signature']).toBe('v1,' + signature);
    const sent = JSON.parse(call.body) as { name: string; data: { message_id: string } };
    expect(sent.name).toBe('message.created');
    expect(call.body).not.toContain('帮我查一下');

    const transport = new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../scripts/dots-mail.ts', import.meta.url)), file,
        `http://127.0.0.1:${(relay.address() as AddressInfo).port}`] });
    await client.connect(transport);
    const onmessage = transport.onmessage;
    transport.onmessage = message => { wire.push(message); onmessage?.(message); };
    // SDK 的客户端会丢掉它不认识的能力字段，所以看线上原文。
    await client.request({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {},
      clientInfo: { name: 'wake-test', version: '1' } } }, z.looseObject({}));
    expect(wire).toMatchObject([{ result: { capabilities: { events: {} } } }]);
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      return JSON.parse(required((result.content as { text: string }[])[0]).text);
    };
    expect(await tool('get_bridge_status')).toMatchObject({ mode: 'event' });
    const inbox = await tool('read_inbox') as { message_id: string; text: string }[];
    expect(inbox).toMatchObject([{ message_id: sent.data.message_id, text: '帮我查一下' }]);
    expect(row(store, id).phase).toBe('read');
    await tool('reply_message', { message_id: sent.data.message_id, text: '查到了' });
    expect(row(store, id)).toMatchObject({ state: 'done', updates: [{ status: 'done', text: '查到了' }] });
    store.delivery.dropSubscription(URL_A);
    expect(await tool('get_bridge_status')).toMatchObject({ mode: 'mail' });
  } finally { await client.close(); store.close(); relay.close(); }
});

test('事件发不出去：同一拍改发邮件并记下原因；Gmail 也没就绪就等下一拍，事件号不变', async () => {
  const dir = root();
  const store = openMailbox(bridgePath(dir));
  try {
    pair(store);
    subscribed(store);
    let ready = true;
    const { io, events, mails, warns } = fakes({ ready: () => ready,
      post: async () => { throw Error('fetch failed', { cause: Error('ECONNRESET') }); } });
    const first = say(store, '第一条');
    await dispatchMail(dir, io);
    expect(mails.map(m => m.text)).toEqual(['第一条']);
    expect(row(store, first).phase).toBe('sent');
    expect(warns[0]).toContain('fetch failed：ECONNRESET');
    expect(store.delivery.finish('dots', required(mails[0]).token, '收到')).toBe(true);

    ready = false;
    events.length = 0;
    const second = say(store, '第二条');
    await dispatchMail(dir, io);
    expect(mails).toHaveLength(1);
    expect(row(store, second).phase).toBe('queued');
    expect(warns[1]).toContain('ECONNRESET');
    ready = true;
    await dispatchMail(dir, io);
    expect(mails.map(m => m.text)).toEqual(['第一条', '第二条']);
    expect(row(store, second).phase).toBe('sent');
    expect(new Set(events.map(e => e.headers['webhook-id'])).size).toBe(1);
    expect(events).toHaveLength(2);
  } finally { store.close(); }
});

test('叫醒 3 分钟没来取信只补发一封邮件；取过信的不补发', async () => {
  let time = Date.now();
  const store = openMailbox(path(), () => time);
  try {
    const q = store.delivery;
    pair(store);
    subscribed(store, time + DAY);
    const { io, mails } = fakes();
    const tick = () => deliver(q, required(q.active('dots')), io);
    const ignored = say(store, '没人取');
    await tick();
    time += 3 * 60_000 - 1;
    await tick();
    expect(mails).toEqual([]);
    time += 1;
    await tick();
    await tick();
    time += 10 * 60_000;
    await tick();
    expect(mails.map(m => m.text)).toEqual(['没人取']);
    expect(row(store, ignored).phase).toBe('sent');
    const [item] = q.collect();
    expect(row(store, ignored).phase).toBe('read');
    q.finish('dots', required(item).message_id, '晚到的回信');

    const taken = say(store, '马上取');
    await tick();
    expect(q.collect()).toHaveLength(1);
    time += 10 * 60_000;
    await tick();
    expect(mails).toHaveLength(1);
    expect(row(store, taken).phase).toBe('read');
  } finally { store.close(); }
});

test('没订阅、过期、退订照旧发邮件；配对验证和 Muse 有订阅也走邮件', async () => {
  const dir = root();
  const store = openMailbox(bridgePath(dir));
  try {
    const q = store.delivery;
    const { io, events, mails } = fakes();
    const mailed = async (text: string) => {
      say(store, text);
      await dispatchMail(dir, io);
      const last = required(mails.at(-1));
      expect(last.text).toBe(text);
      q.finish('dots', last.token, '好');
    };
    subscribed(store);
    q.start({ provider: 'dots', address: addresses.dots });
    await dispatchMail(dir, io);
    expect(mails.map(m => m.kind)).toEqual(['probe']);
    q.finish('dots', required(mails[0]).token, required(mails[0]).text);
    pair(store, 'muse');
    say(store, '给 Muse', 'muse');
    await dispatchMail(dir, io);
    expect(mails.at(-1)).toMatchObject({ provider: 'muse', text: '给 Muse' });
    q.dropSubscription(URL_A);
    await mailed('退订之后');
    subscribed(store, Date.now() - 1);
    await mailed('订阅过期');
    expect(events).toEqual([]);
  } finally { store.close(); }
});

test('订阅协议：列事件、订阅落盘、续订、换地址、挑战回错、参数不对、退订', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const file = path();
  let store = openMailbox(file);
  let echo = true;
  const post: Post = async (_url, _headers, body) =>
    JSON.stringify({ challenge: echo ? (JSON.parse(body) as { challenge: string }).challenge : 'wrong' });
  const server = new Server({ name: 'yuan', version: '1' }, { capabilities: {} });
  const client = new Client({ name: 'platform', version: '1' });
  // 失败时产品代码会打日志，这里不让它刷屏。
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    serveEvents(server, store.delivery, post);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params }, z.looseObject({}));
    const key = secret();
    const request = (url: string) => ({ name: 'message.created', arguments: {}, delivery: { mode: 'webhook', url, secret: key } });
    const saved = () => store.delivery.subscription();

    expect(await rpc('events/list')).toMatchObject({ events: [{ name: 'message.created' }] });
    const first = await rpc('events/subscribe', request(URL_A)) as { id: string; refreshBefore: string };
    expect(saved()).toEqual({ id: first.id, url: URL_A, secret: key, expires: Date.parse(first.refreshBefore) });
    store.close();
    store = openMailbox(file);
    expect(saved()?.id).toBe(first.id);
    // 服务器还握着旧连接，换成新开的库接着测。
    serveEvents(server, store.delivery, post);

    vi.setSystemTime(Date.now() + 60_000);
    const renewed = await rpc('events/subscribe', request(URL_A)) as { id: string; refreshBefore: string };
    expect(renewed.id).toBe(first.id);
    expect(Date.parse(renewed.refreshBefore) - Date.parse(first.refreshBefore)).toBe(60_000);

    const moved = await rpc('events/subscribe', request(URL_B)) as { id: string };
    expect(moved.id).not.toBe(first.id);
    expect(saved()).toMatchObject({ id: moved.id, url: URL_B });

    echo = false;
    await expect(rpc('events/subscribe', request(URL_A))).rejects.toMatchObject({ code: -32015 });
    expect(saved()?.url).toBe(URL_B);
    await expect(rpc('events/subscribe', { name: 'message.created' })).rejects.toMatchObject({ code: -32602 });
    await expect(rpc('events/unsubscribe', {})).rejects.toMatchObject({ code: -32602 });

    await rpc('events/unsubscribe', { delivery: { url: URL_A } });
    expect(saved()?.url).toBe(URL_B);
    await rpc('events/unsubscribe', { delivery: { url: URL_B } });
    expect(saved()).toBeUndefined();
  } finally { log.mockRestore(); vi.useRealTimers(); await client.close(); store.close(); }
});

test('叫醒超时改发邮件但没发出去：小 d 晚到还能取信；没来取的等 Gmail 就绪再发', async () => {
  let time = Date.now();
  const store = openMailbox(path(), () => time);
  try {
    const q = store.delivery;
    pair(store);
    subscribed(store, time + DAY);
    let ready = true, gone = true;
    const { io, mails } = fakes({ ready: () => ready });
    // 发的那一刻发现授权过期，之后连接器就不再就绪。
    io.send = async item => {
      mails.push(item);
      if (!gone) return 'sent';
      ready = false;
      return 'unsent';
    };
    const tick = () => deliver(q, required(q.active('dots')), io);
    const oversleep = async () => { await tick(); time += 3 * 60_000; await tick(); await tick(); };

    const late = say(store, '晚到取信');
    await oversleep();
    expect(mails).toHaveLength(1);
    expect(row(store, late).phase).toBe('woken');
    const [item] = q.collect();
    expect(item).toMatchObject({ text: '晚到取信' });
    expect(row(store, late).phase).toBe('read');
    ready = true; gone = false;
    await tick();
    expect(mails).toHaveLength(1);
    q.finish('dots', required(item).message_id, '回了');

    ready = true; gone = true;
    mails.length = 0;
    const waiting = say(store, '一直没取');
    await oversleep();
    expect(row(store, waiting).phase).toBe('woken');
    ready = true; gone = false;
    await tick(); await tick();
    expect(mails.map(m => m.text)).toEqual(['一直没取', '一直没取']);
    expect(mails[1]?.token).toBe(mails[0]?.token);
    expect(row(store, waiting).phase).toBe('sent');
  } finally { store.close(); }
});
