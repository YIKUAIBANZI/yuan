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
  const manager = new ChannelManager({ ledger, dataDir, factories: [() => createTelegram({ ...security, proxy: null, apiBase: tg.url })], emit: () => undefined, log: () => undefined });
  manager.start(async () => undefined); cleanup.push(() => manager.stop());
  const app = new Hono(); mountChannels(app, { ledger, manager, security, proxy: null, apis: { telegram: tg.url, feishu }, log: (t) => logs.push(t) });
  const put = async (id: string, values: Record<string, string>) => {
    const r = await app.request(`/api/channels/${id}/secrets`, { method: 'PUT', body: JSON.stringify({ values }) });
    return { status: r.status, text: await r.text() };
  };
  return { ledger, tg, manager, keychain, argv, logs, put };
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
