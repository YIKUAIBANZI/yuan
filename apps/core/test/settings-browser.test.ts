import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { BrowserResponse } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { mountBrowser, sitesOf } from '../src/settings/browser.ts';
import type { Live } from '../src/settings/store.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import { browserGuard, browserWindow } from '../src/agent/mcp-browser.ts';
import { browserRig } from './browser-rig.ts';
import { startDesk } from './fakes/fake-chrome.ts';
import { testConfig, waitFor } from './helpers.ts';
import { EXTENSION_DIR } from '../src/chrome/desk.ts';
import { fakeMac } from '../src/settings/mac-port.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function setup(withBrowser = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-sbr-'));
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  let hub: McpHub;
  if (withBrowser) {
    // 规则从设置表现读，和真入口一样。
    const r = await browserRig({ default: 'allow', rules: [] }, true, () => sitesOf(ledger));
    hub = r.hub;
  } else {
    hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  }
  cleanups.push(() => hub.close());
  const live: Live = { config: testConfig(dataDir, 'http://127.0.0.1:9'), workers: { workers: {} } as Live['workers'], watchdog: { budget: { tokens: null } } as Live['watchdog'] };
  const app = new Hono();
  mountBrowser(app, { mcp: hub, ledger, live, emit: () => undefined } as unknown as SettingsDeps);
  const req = async (method: string, body?: object) => {
    const r = await app.request('/api/settings/browser', { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    return { status: r.status, body: await r.json() as BrowserResponse & { error?: string } };
  };
  return { hub, req };
}

it('没设过：默认档是直接用、规则为空，带三档的字；core 没带自带浏览器就没有这一页', async () => {
  const s = await setup();
  const r = await s.req('GET');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ state: 'on', sites: { default: 'allow', rules: [] }, modes: [{ id: 'allow', label: '允许' }, { id: 'ask', label: '每次询问' }, { id: 'block', label: '禁止' }] });
  expect(r.body.other).toBeTruthy();
  expect(r.body.hint).toBeTruthy();

  const none = await setup(false);
  expect((await none.req('GET')).status).toBe(404);
  expect((await none.req('PUT', { on: false })).status).toBe(404);
});

it('存网站权限：整网址存成主机名，同一个网站两行留后一行，读得回来', async () => {
  const s = await setup();
  const put = await s.req('PUT', { sites: { default: 'ask', rules: [{ site: 'https://Example.com/a?b=1', mode: 'ask' }, { site: 'bad.com', mode: 'block' }, { site: 'example.com', mode: 'block' }] } });
  expect(put.status).toBe(200);
  expect(put.body.sites).toEqual({ default: 'ask', rules: [{ site: 'example.com', mode: 'block' }, { site: 'bad.com', mode: 'block' }] });
  expect((await s.req('GET')).body.sites).toEqual(put.body.sites);
});

it('认不出的网站：400 带那句话，原来的规则不动', async () => {
  const s = await setup();
  await s.req('PUT', { sites: { default: 'allow', rules: [{ site: 'a.com', mode: 'ask' }] } });
  const bad = await s.req('PUT', { sites: { default: 'allow', rules: [{ site: 'about:blank', mode: 'block' }] } });
  expect(bad.status).toBe(400);
  expect(bad.body.error).toBe('无法识别「about:blank」，请输入网址，例如 taobao.com');
  expect((await s.req('GET')).body.sites.rules).toEqual([{ site: 'a.com', mode: 'ask' }]);
});

it('存完当场生效：不重启，浏览器闸门就按新规则判', async () => {
  const s = await setup();
  const gate = () => s.hub.gate('browser', 'browser_navigate', { url: 'https://a.com/' });
  expect(gate()).toBeNull();
  await s.req('PUT', { sites: { default: 'allow', rules: [{ site: 'a.com', mode: 'block' }] } });
  expect(gate()).toMatchObject({ block: expect.stringContaining('a.com') });
  await s.req('PUT', { sites: { default: 'ask', rules: [] } });
  expect(gate()).toMatchObject({ enter: expect.any(String) });
});

it('关掉再打开浏览器：状态跟着变，关着时工具没了', async () => {
  const s = await setup();
  const off = await s.req('PUT', { on: false });
  expect(off.body.state).toBe('off');
  expect((await s.req('GET')).body.state).toBe('off');
  expect(s.hub.catalog().filter((t) => t.server === 'browser')).toEqual([]);
  const on = await s.req('PUT', { on: true });
  expect(on.body.state).toBe('on');
  expect(s.hub.catalog().some((t) => t.server === 'browser')).toBe(true);
});

// 带登录窗口的搭法：假窗口、记顺序的 mcp.call、记 emit。
async function windowSetup(withWindow = true, fail = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-sbw-'));
  mkdirSync(join(dataDir, 'config'));
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  const order: string[] = [];
  const wins: EventEmitter[] = [];
  const win = browserWindow('/p', async () => {
    order.push('launch');
    if (fail) throw new Error('没装 Chrome\nCall log:\n  - blah');
    const ee = new EventEmitter(); wins.push(ee);
    return { close: async () => { ee.emit('close'); }, on: (e: 'close', fn: () => void) => ee.on(e, fn) };
  });
  const builtin: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url))], page: true, guard: browserGuard(() => sitesOf(ledger), win) };
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: true, reason: '' }), builtins: [builtin] });
  cleanups.push(() => hub.close());
  const events: unknown[] = [];
  const mcp = { ...hub, call: async (server: string, tool: string, args: unknown) => { order.push(`${server}.${tool}`); return hub.call(server, tool, args); } };
  const app = new Hono();
  mountBrowser(app, { mcp, ledger, live: {} as Live, emit: (e: unknown) => events.push(e), ...(withWindow && { browserWindow: win }) } as unknown as SettingsDeps);
  const get = async () => (await app.request('/api/settings/browser')).json() as Promise<BrowserResponse>;
  const post = async (body: unknown) => { const r = await app.request('/api/settings/browser/window', { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as BrowserResponse & { error?: string } }; };
  const gate = (tool = 'browser_navigate') => hub.gate('browser', tool, { url: 'https://a.com/' });
  return { get, post, gate, order, wins, events, win };
}

it('登录窗口：默认关着；打开时先叫浏览器放出资料夹再起窗口，开着时元的浏览器被拦，页面收到刷新', async () => {
  const s = await windowSetup();
  expect((await s.get()).window).toEqual({ title: '元的浏览器', label: '浏览器窗口', open: false, state: '未打开', action: '打开' });
  const r = await s.post({ open: true });
  expect(r.status).toBe(200);
  expect(r.body.window).toMatchObject({ open: true, state: '已打开', action: '关闭' });
  expect(s.order).toEqual(['browser.browser_close', 'launch']);
  expect(s.events).toContainEqual({ type: 'settings.changed', data: { key: 'browser' } });
  expect(s.gate()).toMatchObject({ block: expect.stringContaining('登录') });
  expect(s.gate('browser_navigate_back')).toMatchObject({ block: expect.stringContaining('登录') });
});

it('登录窗口：主人自己关了窗口，页面收到刷新、显示关着、元的浏览器又能用', async () => {
  const s = await windowSetup();
  await s.post({ open: true });
  const before = s.events.length;
  s.wins[0]?.emit('close');
  expect(s.events.length).toBe(before + 1);
  expect((await s.get()).window?.open).toBe(false);
  expect(s.gate()).toBeNull();
});

it('登录窗口：从设置里关掉', async () => {
  const s = await windowSetup();
  await s.post({ open: true });
  const r = await s.post({ open: false });
  expect(r.status).toBe(200);
  expect(r.body.window?.open).toBe(false);
  expect(s.gate()).toBeNull();
});

it('登录窗口：起不来回 500，只带报错第一行，仍是关着', async () => {
  const s = await windowSetup(true, true);
  const r = await s.post({ open: true });
  expect(r.status).toBe(500);
  expect(r.body).toEqual({ error: '没装 Chrome' });
  expect((await s.get()).window?.open).toBe(false);
});

it('登录窗口：参数不对 400；core 没带窗口时页面里没有这一块，POST 404', async () => {
  const s = await windowSetup();
  expect((await s.post({ open: 'x' })).status).toBe(400);
  expect((await s.post({ open: true, extra: 1 })).status).toBe(400);
  const n = await windowSetup(false);
  expect((await n.get()).window).toBeUndefined();
  expect((await n.post({ open: true })).status).toBe(404);

  const none = await setup(false);
  const app = new Hono();
  mountBrowser(app, { mcp: none.hub, ledger: new Ledger(mkdtempSync(join(tmpdir(), 'yuan-sbn-'))), live: {}, emit: () => undefined, browserWindow: browserWindow('/p') } as unknown as SettingsDeps);
  expect((await app.request('/api/settings/browser/window', { method: 'POST', body: JSON.stringify({ open: true }) })).status).toBe(404);
});

// 主人的 Chrome：自带浏览器旁边多一台默认关着的 chrome，扩展是假的。
async function chromeSetup(withChrome = true) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-sbc-'));
  mkdirSync(join(dataDir, 'config'));
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  const fake = { command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url))], page: true as const };
  const builtins: Builtin[] = [{ name: 'browser', label: '浏览器', ...fake }, ...(withChrome ? [{ name: 'chrome', label: '你的 Chrome', off: true as const, own: true as const, ...fake }] : [])];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }), builtins });
  cleanups.push(() => hub.close());
  const chrome = await startDesk(cleanups, false);
  const mac = fakeMac();
  const events: unknown[] = [];
  const app = new Hono();
  mountBrowser(app, { mcp: hub, ledger, live: {} as Live, emit: (e: unknown) => events.push(e), mac, ...(withChrome && { chrome: chrome.desk }) } as unknown as SettingsDeps);
  const req = async (method: string, body?: object, path = '') => {
    const r = await app.request(`/api/settings/browser${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    return { status: r.status, body: await r.json() as BrowserResponse & { error?: string } };
  };
  return { req, hub, chrome, mac, events };
}
const changed = { type: 'settings.changed', data: { key: 'browser' } };

it('你的 Chrome：core 没带时页面里没有这一项，开它、去安装都是 404', async () => {
  const s = await chromeSetup(false);
  expect((await s.req('GET')).body).not.toHaveProperty('chrome');
  expect((await s.req('PUT', { chrome: true })).status).toBe(404);
  expect((await s.req('POST', undefined, '/extension')).status).toBe(404);
  expect(s.mac.state.installing).toBeUndefined();
});

it('你的 Chrome：默认关着、不提扩展；打开后没连上给「去安装」和怎么装，连上只剩状态', async () => {
  const s = await chromeSetup();
  const off = (await s.req('GET')).body.chrome;
  expect(off).toMatchObject({ title: 'Chrome', on: false });
  expect(off).not.toHaveProperty('link');

  const on = await s.req('PUT', { chrome: true });
  expect(on.status).toBe(200);
  expect(on.body.state).toBe('on');
  expect(on.body.chrome).toMatchObject({ on: true, link: { label: 'Chrome 扩展', ok: false, state: '未连接', action: '安装', hint: expect.stringContaining('开发者模式') } });

  await s.chrome.plug();
  expect((await s.req('GET')).body.chrome?.link).toEqual({ label: 'Chrome 扩展', ok: true, state: '已连接' });

  const back = await s.req('PUT', { chrome: false });
  expect(back.body.chrome).toMatchObject({ on: false });
  expect(back.body.state).toBe('on');
});

it('你的 Chrome：扩展连上、断开时页面收到刷新', async () => {
  const s = await chromeSetup();
  await s.chrome.plug();
  expect(s.events).toEqual([changed]);
  s.chrome.chrome.disconnect();
  await waitFor(() => !s.chrome.desk.connected);
  expect(s.events).toEqual([changed, changed]);
});

it('你的 Chrome：去安装打开的是扩展所在的文件夹', async () => {
  const s = await chromeSetup();
  expect((await s.req('POST', undefined, '/extension')).status).toBe(200);
  expect(s.mac.state.installing).toBe(EXTENSION_DIR);
  expect(existsSync(join(EXTENSION_DIR, 'manifest.json'))).toBe(true);
});

it('开关一次只改一样：带两样的请求 400，什么都不动', async () => {
  const s = await chromeSetup();
  for (const body of [{ on: false, chrome: true }, { chrome: true, sites: { default: 'ask', rules: [] } }]) expect((await s.req('PUT', body)).status).toBe(400);
  const now = (await s.req('GET')).body;
  expect(now).toMatchObject({ state: 'on', chrome: { on: false }, sites: { default: 'allow' } });
});
