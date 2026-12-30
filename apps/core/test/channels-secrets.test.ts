import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { ChannelView } from '@yuan/shared';
import { ChannelManager } from '../src/channels/manager.ts';
import { createTelegram } from '../src/channels/telegram.ts';
import { mountChannels } from '../src/http/channels.ts';
import { Ledger } from '../src/ledger/db.ts';
import type { RunSecurity } from '../src/secrets.ts';
import { until } from './fakes/fake-sink.ts';
import { startFakeTelegram } from './fakes/telegram-server.ts';
import { fakeKeychain } from './helpers.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

async function rig({ token = '111:right', saved = {} as Record<string, string>, feishu = '' } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-ch-')); const ledger = new Ledger(dataDir); cleanup.push(() => ledger.close());
  const tg = await startFakeTelegram({ token }); cleanup.push(() => tg.close());
  const { items: keychain, runSecurity: keep } = fakeKeychain(); const argv: string[] = []; const logs: string[] = [];
  for (const [name, value] of Object.entries(saved)) keychain.set(`yuan/${name}`, value);
  const runSecurity: RunSecurity = (command, args, env, input) => { argv.push(args.join(' ')); return keep(command, args, env, input); };
  const security = { env: {}, runSecurity };
  // 同一个账本和钥匙串上起一份元；再调一次就是重启以后的那份。
  const boot = () => {
    const manager = new ChannelManager({ ledger, dataDir, factories: [() => createTelegram({ ...security, proxy: null, apiBase: tg.url })], emit: () => undefined, log: () => undefined });
    manager.start(async () => undefined); cleanup.push(() => manager.stop());
    const app = new Hono(); mountChannels(app, { ledger, manager, security, proxy: null, apis: { telegram: tg.url, feishu }, log: (t) => logs.push(t) });
    const post = async (action: 'disconnect' | 'reconnect') => {
      const r = await app.request(`/api/channels/telegram/${action}`, { method: 'POST' });
      expect(r.status).toBe(200);
      return (await r.json()) as ChannelView;
    };
    return { manager, app, post };
  };
  const { manager, app, post } = boot();
  const put = async (id: string, values: Record<string, string>) => {
    const r = await app.request(`/api/channels/${id}/secrets`, { method: 'PUT', body: JSON.stringify({ values }) });
    return { status: r.status, text: await r.text() };
  };
  return { ledger, tg, manager, keychain, argv, logs, put, post, boot };
}
const TOKEN = 'telegram-bot-token';

it('填对 token：存进钥匙串，自己变成等绑定、带 6 位码；密钥不进命令行参数、日志和响应', async () => {
  const r = await rig();
  await until(() => r.manager.view('telegram').state === 'off');
  const done = await r.put('telegram', { [TOKEN]: ' 111:right ' });
  expect(done.status).toBe(200);
  expect((JSON.parse(done.text) as ChannelView).state).toBe('connecting');
  expect([...r.keychain]).toEqual([[`yuan/${TOKEN}`, '111:right']]);
  await until(() => r.manager.view('telegram').state === 'needs_binding');
  expect(r.manager.view('telegram').bind_code).toMatch(/^\d{6}$/);
  expect(JSON.stringify([done.text, r.argv, r.logs])).not.toContain('111:right');
});

it('平台不认、连不上是两句话，什么都不存；日志有原始报错、没有密钥', async () => {
  const r = await rig();
  const refused = await r.put('telegram', { [TOKEN]: '111:wrong' });
  await r.tg.close();
  const down = await r.put('telegram', { [TOKEN]: '111:wrong' });
  expect([refused.status, down.status]).toEqual([400, 400]);
  expect(refused.text).toContain('Telegram 不认这个 token'); expect(down.text).toContain('连不上 Telegram');
  expect(r.keychain.size).toBe(0);
  expect(r.logs[0]).toContain('getMe 401 Unauthorized'); expect(r.logs[1]).toContain('ECONNREFUSED');
  expect(JSON.stringify([refused, down, r.logs])).not.toContain('111:wrong');
  expect((await r.put('telegram', { [TOKEN]: '有空 格' })).text).toContain('密钥只能是可见的英文字符');
  expect((await r.put('telegram', { 'relay-key': 'x' })).status).toBe(400);
});

it('换 token：同一个机器人留着主人和游标；换成另一个机器人就重新绑定、从头收', async () => {
  const bound = async (saved: string) => {
    const r = await rig({ saved: { [TOKEN]: saved } });
    r.manager.bind('telegram', { id: '7', label: '@b***z', chatId: '7' });
    r.ledger.db.prepare("INSERT OR REPLACE INTO channel_cursors VALUES('telegram','500','now')").run();
    expect((await r.put('telegram', { [TOKEN]: '111:right' })).status).toBe(200);
    await until(() => ['connected', 'needs_binding'].includes(r.manager.view('telegram').state));
    return { state: r.manager.view('telegram').state, cursor: r.ledger.db.prepare("SELECT value FROM channel_cursors WHERE channel='telegram'").get() };
  };
  expect(await bound('111:old')).toEqual({ state: 'connected', cursor: { value: '500' } });
  expect(await bound('222:old')).toEqual({ state: 'needs_binding', cursor: undefined });
});

it('飞书：两格一起验，HTTP 200 但 code 不是 0 也算不认', async () => {
  const server = createServer((req, res) => { let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => {
    res.end(JSON.stringify((JSON.parse(raw) as { app_secret: string }).app_secret === 'good' ? { code: 0 } : { code: 10003, msg: 'invalid param' })); }); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok)); cleanup.push(() => server.close());
  const r = await rig({ feishu: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const bad = await r.put('feishu', { 'feishu-app-id': 'cli_1', 'feishu-app-secret': 'nope' });
  expect(bad.status).toBe(400); expect(bad.text).toContain('飞书不认'); expect(r.keychain.size).toBe(0);
  expect((await r.put('feishu', { 'feishu-app-id': 'cli_1' })).status).toBe(400);
  expect((await r.put('feishu', { 'feishu-app-id': 'cli_1', 'feishu-app-secret': 'good' })).status).toBe(200);
  expect(Object.fromEntries(r.keychain)).toEqual({ 'yuan/feishu-app-id': 'cli_1', 'yuan/feishu-app-secret': 'good' });
});

/** 长轮询最长挂 1 秒：过这么久还没有新请求，才算真停了。 */
const polls = (tg: { calls: string[] }) => tg.calls.filter((m) => m === 'getUpdates').length;
const quiet = () => new Promise((r) => setTimeout(r, 1500));

it('等绑定时断开：变成已断开、不摊输入框也不给绑定码，token 留着，不再向 Telegram 收消息', async () => {
  const r = await rig({ saved: { [TOKEN]: '111:right' } });
  await until(() => r.manager.view('telegram').state === 'needs_binding' && polls(r.tg) > 0);
  const view = await r.post('disconnect');
  expect(view).toMatchObject({ state: 'off', paused: true, owner: null });
  expect(view.setup).toBeUndefined();
  expect(view.bind_code).toBeUndefined();
  expect(r.keychain.get(`yuan/${TOKEN}`)).toBe('111:right');
  const before = polls(r.tg);
  await quiet();
  expect(polls(r.tg)).toBe(before);
});

const bound = async () => {
  const r = await rig({ saved: { [TOKEN]: '111:right' } });
  r.manager.bind('telegram', { id: '7', label: '@b***z', chatId: '7' });
  await until(() => r.manager.view('telegram').state === 'connected' && polls(r.tg) > 0);
  const sys = () => r.ledger.db.prepare('SELECT text FROM chat_sys').all().map((row) => (row as { text: string }).text);
  const alerts = () => r.ledger.db.prepare("SELECT status FROM inbox_items WHERE kind='alert'").all().map((row) => (row as { status: string }).status);
  return { ...r, sys, alerts };
};

it('已绑定且连着时断开：绑定没了，对话里不多灰字，「需要你」不新开', async () => {
  const r = await bound();
  const before = r.sys();
  expect(await r.post('disconnect')).toMatchObject({ state: 'off', paused: true, owner: null });
  expect(r.manager.binding('telegram')).toBeUndefined();
  expect(r.sys()).toEqual(before);
  expect(r.alerts()).toEqual([]);
});

it('掉线挂着「需要你」时断开：那条收掉，也不写「连上了」', async () => {
  const r = await bound();
  r.tg.revoke();
  await until(() => r.manager.view('telegram').state === 'disconnected');
  expect(r.alerts()).toEqual(['open']);
  const before = r.sys();
  await r.post('disconnect');
  expect(r.alerts()).toEqual(['resolved']);
  expect(r.sys()).toEqual(before);
});

it('断开后重启元还是断开的、不连 Telegram；点连接才回到等绑定、给新的 6 位码', async () => {
  const r = await rig({ saved: { [TOKEN]: '111:right' } });
  await until(() => r.manager.view('telegram').state === 'needs_binding');
  const old = r.manager.view('telegram').bind_code;
  await r.post('disconnect');
  await r.manager.stop();
  const calls = r.tg.calls.length;
  const next = r.boot();
  expect(next.manager.view('telegram')).toMatchObject({ state: 'off', paused: true });
  await quiet();
  expect(r.tg.calls.length).toBe(calls);
  await next.post('reconnect');
  await until(() => next.manager.view('telegram').state === 'needs_binding');
  const view = next.manager.view('telegram');
  expect(view.paused).toBeUndefined();
  expect(view.bind_code).toMatch(/^\d{6}$/);
  // 百万分之一会撞上同一个码。
  expect(view.bind_code).not.toBe(old);
});

it('断开后存一个新 token：直接连上，重启后也照连', async () => {
  const r = await rig({ saved: { [TOKEN]: '222:old' } });
  await r.post('disconnect');
  expect((await r.put('telegram', { [TOKEN]: '111:right' })).status).toBe(200);
  await until(() => r.manager.view('telegram').state === 'needs_binding');
  expect(r.manager.view('telegram').paused).toBeUndefined();
  await r.manager.stop();
  const next = r.boot();
  await until(() => next.manager.view('telegram').state === 'needs_binding');
});
