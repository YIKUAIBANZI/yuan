import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DevicesResponse, MacResponse } from '@yuan/shared';
import { endTurn, openTurn } from '../src/agent/turns.ts';
import { watchdogSchema } from '../src/config.ts';
import { BOARD_HOST, mountBoard } from '../src/http/board.ts';
import { StreamHub } from '../src/http/server.ts';
import { Ledger } from '../src/ledger/db.ts';
import { createPairCode } from '../src/pairing.ts';
import { checkAwake, mountMac, startKeepAwake } from '../src/settings/mac.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { macPower } from '../src/platform/mac/power.ts';
import { mountSettings, type SettingsDeps } from '../src/settings/http.ts';
import { applySettings, type Live } from '../src/settings/store.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { testConfig } from './helpers.ts';

const PORT = 8765; const base = `http://${BOARD_HOST}:${PORT}`;
let dir: string; let ledger: Ledger; let deps: SettingsDeps; let app: Hono; let mac: ReturnType<typeof fakeDesktop>; let live: Live;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-settings-system-'));
  ledger = new Ledger(dir); mac = fakeDesktop();
  live = { config: testConfig(dir, 'http://127.0.0.1:1'), workers: loadWorkers(join(dir, 'config/workers.yaml')), watchdog: watchdogSchema.parse({}) };
  deps = { dataDir: dir, ledger, live, env: {}, desktop: mac, emit: () => undefined } as unknown as SettingsDeps;
  app = new Hono();
  mountBoard(app, { dataDir: dir, ledger, hub: new StreamHub(), port: () => PORT });
  mountSettings(app, deps);
});
afterEach(() => ledger.close());

async function pair(ua: string) {
  const { code } = createPairCode(dir);
  const r = await app.request(`${base}/api/pair`, { method: 'POST', headers: { Origin: base, Host: `${BOARD_HOST}:${PORT}`, 'Content-Type': 'application/json', 'User-Agent': ua }, body: JSON.stringify({ code }) });
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const { session_id } = await r.json() as { session_id: string };
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers); headers.set('Cookie', cookie); headers.set('Host', `${BOARD_HOST}:${PORT}`);
    if (init.method && init.method !== 'GET') headers.set('Origin', base);
    return app.request(`${base}${path}`, { ...init, headers });
  };
  return { id: session_id, call };
}
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const put = (call: Awaited<ReturnType<typeof pair>>['call'], body: unknown) => call('/api/settings/mac', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

it('设备：认出标签，当前这台排第一，撤销后不再列出', async () => {
  const shell = await pair(MAC_UA); const chrome = await pair(CHROME_UA);
  const list = async (from: typeof shell) => await (await from.call('/api/settings/devices')).json() as DevicesResponse;
  await list(chrome);
  const seen = await list(shell);
  expect(seen.devices.map(d => [d.label, d.current, d.online])).toEqual([['Mac 应用', true, true], ['Chrome', false, true]]);
  expect(seen.pair).toContain('open');
  expect((await list(chrome)).devices.map(d => d.label)).toEqual(['Chrome', 'Mac 应用']);
  await chrome.call(`/api/privileged/sessions/${shell.id}/revoke`, { method: 'POST' });
  expect((await list(chrome)).devices.map(d => d.label)).toEqual(['Chrome']);
  ledger.db.prepare('UPDATE board_sessions SET last_seen=? WHERE id=?').run(new Date(Date.now() - 300000).toISOString(), chrome.id);
  ledger.db.prepare('UPDATE board_sessions SET label=NULL WHERE id=?').run(chrome.id);
  expect((await list(chrome)).devices[0]).toMatchObject({ label: '浏览器', online: true });
});

it('这台 Mac：自启开关；不休眠只在开着且有活时撑着，关掉立刻放手，重启后开关还在', async () => {
  const s = await pair(MAC_UA);
  const get = async () => await (await s.call('/api/settings/mac')).json() as MacResponse;
  expect(await get()).toEqual({ autostart: false, keep_awake: { on: false, awake: false }, awake_plugged: false });
  expect(await (await put(s.call, { autostart: true })).json()).toMatchObject({ autostart: true });
  expect(mac.state.autostart).toBe(true);

  await put(s.call, { keep_awake: true });
  expect((await get()).keep_awake).toEqual({ on: true, awake: false });
  openTurn(ledger, { id: 't1', via: 'web', source: 'chat', at: new Date().toISOString() });
  checkAwake(deps);
  expect((await get()).keep_awake).toEqual({ on: true, awake: true });
  endTurn(ledger, 't1', 'replied', new Date().toISOString());
  checkAwake(deps);
  expect((await get()).keep_awake.awake).toBe(false);

  openTurn(ledger, { id: 't2', via: 'web', source: 'chat', at: new Date().toISOString() }); checkAwake(deps);
  expect(mac.state.held).toBe(true);
  expect((await put(s.call, { keep_awake: false })).status).toBe(200);
  expect(mac.state.held).toBe(false);

  const again = new Hono(); mountMac(again, { ...deps, desktop: fakeDesktop() });
  expect((await (await again.request('/api/settings/mac')).json() as MacResponse).keep_awake.on).toBe(false);
  await put(s.call, { keep_awake: true });
  applySettings(ledger, live);
  const reopened = new Hono(); mountMac(reopened, { ...deps, desktop: fakeDesktop() });
  expect((await (await reopened.request('/api/settings/mac')).json() as MacResponse).keep_awake.on).toBe(true);
  expect((await put(s.call, { autostart: 'yes' })).status).toBe(400);
});

it('接通电源时防止休眠：开着就撑着，不用有活；和干活时不休眠各管各的', async () => {
  const s = await pair(MAC_UA);
  const body = await (await put(s.call, { awake_plugged: true })).json() as MacResponse;
  expect(body.awake_plugged).toBe(true);
  expect(mac.state.plugged).toBe(true);
  expect(mac.state.held).toBe(false);

  await put(s.call, { keep_awake: true });
  openTurn(ledger, { id: 't1', via: 'web', source: 'chat', at: new Date().toISOString() }); checkAwake(deps);
  expect(mac.state).toMatchObject({ held: true, plugged: true });
  endTurn(ledger, 't1', 'replied', new Date().toISOString()); checkAwake(deps);
  expect(mac.state).toMatchObject({ held: false, plugged: true });

  expect(((await (await put(s.call, { awake_plugged: false })).json()) as MacResponse).awake_plugged).toBe(false);
  expect(mac.state.plugged).toBe(false);

  await put(s.call, { awake_plugged: true });
  const reopened = new Hono(); mountMac(reopened, { ...deps, desktop: fakeDesktop() });
  expect((await (await reopened.request('/api/settings/mac')).json() as MacResponse).awake_plugged).toBe(true);
});

it('接通电源时防止休眠：core 一启动就撑上，停掉时放手', async () => {
  const s = await pair(MAC_UA);
  await put(s.call, { awake_plugged: true });
  mac.state.plugged = false;
  const stop = startKeepAwake(deps);
  expect(mac.state.plugged).toBe(true);
  stop();
  expect(mac.state.plugged).toBe(false);
});

it('不休眠的定时检查：停掉时放手', () => {
  const stop = startKeepAwake(deps);
  mac.power.hold('busy'); stop();
  expect(mac.state.held).toBe(false);
});

it('真机自启：写出 launchd 的 plist，关掉后文件没了', () => {
  const home = mkdtempSync(join(tmpdir(), 'yuan-fake-home-'));
  mkdirSync(join(home, 'Library'), { recursive: true });
  const power = macPower({ dataDir: dir, env: { HOME: home, PATH: '/usr/bin:/bin' } });
  expect(power.autostart()).toBe(false);
  power.setAutostart(true);
  expect(power.autostart()).toBe(true);
  const text = readFileSync(join(home, 'Library/LaunchAgents/com.banz.yuan-core.plist'), 'utf8');
  expect(text).toContain('com.banz.yuan-core'); expect(text).toContain(dir); expect(text).toContain('<string>start</string>');
  power.setAutostart(false);
  expect(power.autostart()).toBe(false);
  expect(power.held('busy')).toBe(false);
});
