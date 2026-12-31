// 「元的浏览器」选了本机 Profile：假的 home、假 Mac、假扩展；不开浏览器，不碰真实的资料。
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { BrowserResponse } from '@yuan/shared';
import { GOOGLE_REFUSED } from '../src/agent/device-notes.ts';
import { startMcp, type Builtin } from '../src/agent/mcp.ts';
import { browserBuiltin, browserGuard, browserWindow, profileOf } from '../src/agent/mcp-browser.ts';
import { chromeBuiltin, profileBuiltin } from '../src/agent/mcp-chrome.ts';
import { ChromeDesk, EXTENSION_DIR } from '../src/chrome/desk.ts';
import { Lines } from '../src/chrome/link.ts';
import { Profiles } from '../src/chrome/profiles.ts';
import { Ledger } from '../src/ledger/db.ts';
import { profileScanner } from '../src/settings/browser-profiles.ts';
import { mountBrowser, sitesOf } from '../src/settings/browser.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { platform } from '../src/platform/index.ts';
import { setSetting, type Live } from '../src/settings/store.ts';
import { createCore } from '../src/start.ts';
import { toolEnv } from './browser-rig.ts';
import { FakeChrome } from './fakes/fake-chrome.ts';
import { boardClient, present, testConfig, waitFor, installBrowsers, browserApp, browserBundle } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const FAKE_BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
const fakeBrowser = { command: process.execPath, args: [FAKE_BROWSER], page: true as const };
const WORK = 'chrome/Profile 1';
const HOME_PROFILE = 'chrome/Default';
const WAIT = { every: 20, missing: 300, giveUp: 20_000, wake: 800 };

type Info = Record<string, { name: string; user_name?: string }>;
function fakeHome(info: Info = { Default: { name: '个人' }, 'Profile 1': { name: '工作', user_name: 'work@example.com' } }) {
  const home = mkdtempSync(join(tmpdir(), 'yuan-cph-'));
  const state = installBrowsers(home, ['Google Chrome'])('Google/Chrome');
  mkdirSync(dirname(state), { recursive: true });
  const write = (now: Info) => writeFileSync(state, JSON.stringify({ profile: { info_cache: now } }));
  write(info);
  return { home, write, scan: profileScanner(() => undefined, platform.desktop({ dataDir: home, env: {} }).chrome, home) };
}

// 扩展连进来的那个端口。
async function port(lines: Lines) {
  const server = createServer();
  lines.mount(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // 线断干净了再让后面关账本：断开时还要读一次设置。
  cleanups.push(async () => { lines.close(); await waitFor(() => lines.all.size === 0); server.close(); });
  return (server.address() as AddressInfo).port;
}
/** 一个 Profile 里装的扩展连上来；不给 id 是旧版扩展。 */
async function plug(at: number, lines: Lines, id?: string) {
  const chrome = new FakeChrome();
  const before = lines.all.size;
  await chrome.connect(`ws://127.0.0.1:${at}/chrome${id ? `?id=${id}` : ''}`);
  await waitFor(() => lines.all.size > before);
  cleanups.push(() => chrome.disconnect());
  return chrome;
}

type Opts = { dataDir?: string; yours?: boolean; window?: boolean; realBrowser?: boolean; info?: Info };
async function rig(o: Opts = {}) {
  const dataDir = o.dataDir ?? mkdtempSync(join(tmpdir(), 'yuan-cpr-'));
  mkdirSync(join(dataDir, 'config'), { recursive: true });
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  const home = fakeHome(o.info);
  const lines = new Lines();
  const at = await port(lines);
  const mac = fakeDesktop();
  const profiles = new Profiles(lines, home.scan, WAIT);
  cleanups.push(() => profiles.close());
  profiles.start({ ledger, chrome: mac.chrome, port: () => at, log: () => undefined });
  const yours = o.yours ? new ChromeDesk(lines) : undefined;
  if (yours) cleanups.push(() => yours.relay.close());
  let moved: ((urls: string[]) => void) | undefined;
  const win = browserWindow(profileOf(dataDir), async (_dir, urls) => {
    moved = urls;
    const ee = new EventEmitter();
    return { close: async () => { ee.emit('close'); }, on: (e: 'close', fn: () => void) => ee.on(e, fn) };
  });
  const sites = () => sitesOf(ledger);
  const builtins: Builtin[] = [
    o.realBrowser ? browserBuiltin(dataDir, sites, win, () => profiles.name) : { name: 'browser', label: '浏览器', ...fakeBrowser, guard: browserGuard(sites, win) },
    ...(yours ? [{ ...chromeBuiltin(dataDir, sites, yours), ...fakeBrowser }] : []),
    profileBuiltin(dataDir, sites, profiles),
  ];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: true, reason: '' }), builtins });
  cleanups.push(() => hub.close());
  const events: unknown[] = [];
  const app = new Hono();
  mountBrowser(app, { mcp: hub, ledger, live: {} as Live, emit: (e: unknown) => events.push(e), desktop: mac, profiles, ...(yours && { chrome: yours }), ...(o.window && { browserWindow: win }) } as unknown as SettingsDeps);
  const req = async (method: string, body?: object, path = '') => {
    const r = await app.request(`/api/settings/browser${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    return { status: r.status, body: await r.json() as BrowserResponse & { error?: string } };
  };
  const view = async () => (await req('GET')).body;
  const status = async () => present((await view()).profile).status;
  const pick = (profile: string | null) => req('PUT', { profile });
  const press = (action: 'connect' | 'install') => req('POST', { action }, '/profile');
  /** 元用选中那台做一步。 */
  const use = (tool = 'tabs', args: object = {}) => hub.call('profile', tool, args, undefined, 't1');
  /** 元这一轮看到的工具说明。 */
  const told = () => Object.fromEntries(hub.tools(toolEnv()).map((t) => [t.name, t.description]));
  /** 在某个 Profile 里认一遍：点连接，那个 Profile 里出现这一页。 */
  const bind = async (id: string, ext: string) => {
    await pick(id);
    const chrome = await plug(at, lines, ext);
    await press('connect');
    const url = present(mac.state.profiles.at(-1)?.url);
    const tab = chrome.seed(url);
    await waitFor(async () => (await status())?.ok === true);
    // 认的那一页收拾完（关掉或换成新标签页）才算认完。
    await waitFor(() => chrome.tabs.get(tab.id)?.url !== url);
    return chrome;
  };
  return { app: browserApp(home.home, 'Google Chrome'), dataDir, ledger, home, lines, at, mac, profiles, yours, hub, events, req, view, status, pick, press, use, told, bind, win, pages: (urls: string[]) => present(moved)(urls) };
}
const drop = async (lines: Lines, chrome: FakeChrome) => { const before = lines.all.size; chrome.disconnect(); await waitFor(() => lines.all.size < before); };

it('默认是独立环境：选项是它加本机各 Profile，浏览器带取图标的编号，没有连接状态', async () => {
  const s = await rig();
  const p = present((await s.view()).profile);
  expect(p).toMatchObject({ value: null });
  expect(p.browsers).toEqual([{ name: 'Chrome', bundle: browserBundle('com.google.Chrome') }]);
  expect(p.options).toEqual([{ id: null, label: '独立环境', note: '默认' }, { id: HOME_PROFILE, label: '个人', group: 'Chrome' }, { id: WORK, label: '工作', group: 'Chrome', email: 'work@example.com' }]);
  expect(p).not.toHaveProperty('status');
});

it('本机一个 Profile 都没有：只有默认项', async () => {
  const s = await rig({ info: {} });
  expect(present((await s.view()).profile).options).toEqual([{ id: null, label: '独立环境', note: '默认' }]);
});

it('选了 Profile：重开后选择和认过的扩展都还在，扩展一连上就是已连接；能选回默认', async () => {
  const s = await rig();
  await s.bind(WORK, 'ext-work');
  const ledger = new Ledger(s.dataDir); cleanups.push(() => ledger.close());
  const lines = new Lines();
  const at = await port(lines);
  const again = new Profiles(lines, s.home.scan, WAIT);
  cleanups.push(() => again.close());
  again.start({ ledger, chrome: fakeDesktop().chrome, port: () => at, log: () => undefined });
  expect(again.value).toBe(WORK);
  await plug(at, lines, 'ext-work');
  await waitFor(() => again.desk.connected);

  const back = await s.pick(null);
  expect(back.status).toBe(200);
  expect(back.body.profile).toMatchObject({ value: null });
});

it('选一个不存在的：400，原来的选择不动', async () => {
  const s = await rig();
  await s.pick(WORK);
  const bad = await s.pick('chrome/Profile 9');
  expect(bad.status).toBe(400);
  expect(bad.body.error).toContain('找不到这个 Profile');
  expect((await s.view()).profile?.value).toBe(WORK);
});

it('选中的 Profile 后来从本机删了：说找不到，选项里还列着它', async () => {
  const s = await rig();
  await s.pick(WORK);
  s.home.write({ Default: { name: '个人' } });
  const p = present((await s.view()).profile);
  expect(p).toMatchObject({ value: WORK, status: { ok: false, text: '找不到这个 Profile' } });
  expect(p.options).toContainEqual({ id: WORK, label: 'Profile 1', group: 'Chrome' });
  expect((await s.press('connect')).status).toBe(400);
});

it('点连接：在那个应用和目录里打开带口令的页；扩展看到了就认下、关掉认的页、别的页不动、显示已连接', async () => {
  const s = await rig();
  await s.pick(WORK);
  expect(await s.status()).toEqual({ ok: false, text: '未连接', action: { id: 'connect', label: '连接' } });
  const chrome = await plug(s.at, s.lines, 'ext-work');
  const r = await s.press('connect');
  expect(r.status).toBe(200);
  expect(r.body.profile?.status).toEqual({ ok: false, busy: true, text: '正在连接' });
  const opened = present(s.mac.state.profiles.at(-1));
  expect(opened).toMatchObject({ app: s.app, dir: 'Profile 1' });
  expect(opened.url).toMatch(new RegExp(`^http://yuan\\.localhost:${s.at}/profile/[0-9a-f-]{36}$`));
  const mine = chrome.seed('https://mail.example.com/');
  const tab = chrome.seed(present(opened.url));
  const again = chrome.seed(present(opened.url));
  await waitFor(async () => (await s.status())?.ok === true);
  expect((await s.status())?.text).toBe('已连接');
  await waitFor(() => !chrome.tabs.has(tab.id) && !chrome.tabs.has(again.id));
  expect([...chrome.tabs.values()]).toEqual([mine]);
  expect(mine.url).toBe('https://mail.example.com/');
});

it.each([1, 3])('那个 Profile 里只有认的页（%i 张）：留第一张换成新标签页，一直已连接、线不断', async (count) => {
  const s = await rig();
  await s.pick(WORK);
  const chrome = await plug(s.at, s.lines, 'ext-work');
  await s.press('connect');
  const url = present(s.mac.state.profiles.at(-1)?.url);
  const [first] = Array.from({ length: count }, () => chrome.seed(url));
  await waitFor(async () => (await s.status())?.ok === true);
  await delay(200);
  expect(await s.status()).toEqual({ ok: true, text: '已连接' });
  expect(s.lines.all.size).toBe(1);
  expect([...chrome.tabs.values()].map((t) => [t.id, t.url])).toEqual([[present(first).id, 'chrome://newtab/']]);
});

it('没装扩展：提示安装；安装带对应的应用和目录；装上之后照样认得出', async () => {
  const s = await rig();
  await s.pick(WORK);
  await s.press('connect');
  await waitFor(async () => (await s.status())?.text === '未检测到扩展');
  expect(await s.status()).toMatchObject({ ok: false, install: true, action: { id: 'install', label: '安装' }, hint: expect.stringContaining('开发者模式') });
  expect((await s.press('install')).status).toBe(200);
  expect(s.mac.state.installing).toBe(EXTENSION_DIR);
  expect(s.mac.state.installingAt).toMatchObject({ app: s.app, dir: 'Profile 1', url: expect.stringContaining('/profile/') });
  const chrome = await plug(s.at, s.lines, 'ext-new');
  chrome.seed(present(s.mac.state.installingAt).url);
  await waitFor(async () => (await s.status())?.text === '已连接');
});

it('没带编号的旧扩展看到了那一页：说要重新加载，不认它', async () => {
  const s = await rig();
  await s.pick(WORK);
  const old = await plug(s.at, s.lines);
  await s.press('connect');
  old.seed(present(s.mac.state.profiles.at(-1)?.url));
  await waitFor(async () => (await s.status())?.text === '扩展需要重新加载');
  expect(await s.status()).toMatchObject({ ok: false, action: { id: 'install', label: '打开扩展页' } });
  expect(await s.status()).not.toHaveProperty('install');
});

it('浏览器打不开：500 带原因第一行，状态回到未连接', async () => {
  const s = await rig();
  await s.pick(WORK);
  s.mac.chrome.open = async () => { throw Object.assign(new Error('Command failed'), { stderr: 'Unable to find application\n详情' }); };
  const r = await s.press('connect');
  expect(r).toMatchObject({ status: 500, body: { error: 'Unable to find application' } });
  expect((await s.status())?.text).toBe('未连接');
});

it('选中的没连上、别的 Profile 连着：元得到「没连上」那句，别的 Profile 一次调用都没收到', async () => {
  const s = await rig();
  const other = await s.bind(HOME_PROFILE, 'ext-home');
  const picked = await s.bind(WORK, 'ext-work');
  await drop(s.lines, picked);
  other.calls.length = 0;
  for (const [tool, args] of [['tabs', {}], ['open_tab', { url: 'https://a.com/', task: '查' }], ['browser_snapshot', {}]] as const) {
    const r = await s.use(tool, args);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('选了「Chrome · 工作」，现在没连上');
  }
  expect(other.calls).toEqual([]);
});

it('认过的 Profile 没开着：后台按它的应用和目录打开，连上后接着做', async () => {
  const s = await rig();
  const picked = await s.bind(WORK, 'ext-work');
  await drop(s.lines, picked);
  s.mac.state.profiles.length = 0;
  const running = s.use();
  await waitFor(() => s.mac.state.profiles.length > 0);
  expect(s.mac.state.profiles).toMatchObject([{ app: s.app, dir: 'Profile 1' }]);
  expect(s.mac.state.profiles[0]).not.toHaveProperty('url');
  const back = await plug(s.at, s.lines, 'ext-work');
  back.seed('https://work.example.com/', { title: '工单' });
  const r = await running;
  expect(r.isError).toBeFalsy();
  expect(r.text).toContain('https://work.example.com/');
});

it('没认过的 Profile：元要用时不去开它', async () => {
  const s = await rig();
  await s.pick(WORK);
  expect((await s.use()).text).toContain('没连上');
  expect(s.mac.state.profiles).toEqual([]);
});

it('你的 Chrome 不受影响：用先连上的那条，断了换下一条；换 Profile 不改它的开关和状态', async () => {
  const s = await rig({ yours: true });
  await s.req('PUT', { chrome: true });
  const first = await plug(s.at, s.lines, 'ext-home');
  const second = await plug(s.at, s.lines, 'ext-work');
  first.seed('https://first.com/'); second.seed('https://second.com/');
  const urls = async () => (await present(s.yours).tabs()).map((t) => t.url);
  const before = (await s.view()).chrome;
  expect(before).toMatchObject({ on: true, link: { ok: true } });
  expect(await urls()).toEqual(['https://first.com/']);

  await s.pick(WORK);
  await s.press('connect');
  second.seed(present(s.mac.state.profiles.at(-1)?.url));
  await waitFor(() => s.profiles.desk.connected);
  expect((await s.view()).chrome).toEqual(before);
  expect((await urls())).toEqual(['https://first.com/']);
  expect((await s.use()).text).toContain('second.com');

  await drop(s.lines, first);
  expect((await urls()).filter((u) => u.includes('second.com'))).toHaveLength(1);
  await s.pick(null);
  expect((await s.view()).chrome).toEqual(before);
});

it('登录窗口开着换 Profile：409 带原因，选择没变；选了 Profile 后没有登录按钮', async () => {
  const s = await rig({ window: true });
  await s.req('POST', { open: true }, '/window');
  const r = await s.pick(WORK);
  expect(r).toMatchObject({ status: 409, body: { error: '请先关闭登录窗口' } });
  expect((await s.view()).profile?.value).toBeNull();
  await s.req('POST', { open: false }, '/window');
  expect((await s.pick(WORK)).status).toBe(200);
  expect((await s.view()).window).not.toHaveProperty('action');
  expect((await s.req('POST', { open: true }, '/window')).status).toBe(409);
});

it('Profile 那台正被一轮占着：换 Profile 回 409 带那件事的名字，选择没变', async () => {
  const s = await rig();
  await s.bind(WORK, 'ext-work');
  await s.profiles.desk.open('t1', '查机票');
  expect(await s.status()).toMatchObject({ using: true, text: '正在使用：查机票' });
  for (const next of [HOME_PROFILE, null]) {
    const r = await s.pick(next);
    expect(r).toMatchObject({ status: 409, body: { error: expect.stringContaining('查机票') } });
  }
  expect((await s.view()).profile?.value).toBe(WORK);
  await s.profiles.desk.end('t1');
  expect((await s.pick(null)).status).toBe(200);
});

it('工具说明随选择变、不带邮箱；工人的目录里没有 profile 服务；关掉元的浏览器它的工具也没了', async () => {
  const s = await rig({ realBrowser: true, info: { Default: { name: 'boss@example.com', user_name: 'boss@example.com' }, 'Profile 1': { name: '工作', user_name: 'work@example.com' } } });
  const navigate = () => present(s.told().mcp__browser__browser_navigate);
  expect(navigate()).toContain('主人的 Chrome（chrome）连着就先用它');
  expect(s.told()).not.toHaveProperty('mcp__profile__open_tab');

  await s.pick(WORK);
  expect(navigate()).toContain('先用主人选的 Profile「Chrome · 工作」');
  expect(s.told().mcp__profile__open_tab).toContain('现在选的是「Chrome · 工作」');
  expect(s.hub.catalog().map((t) => t.server)).toContain('browser');
  expect(s.hub.catalog().map((t) => t.server)).not.toContain('profile');

  await s.pick(HOME_PROFILE);
  expect(s.told().mcp__profile__open_tab).toContain('现在选的是「Chrome · Default」');
  expect(navigate()).toContain('「Chrome · Default」');
  expect(Object.values(s.told()).join('\n')).not.toContain('@example.com');

  await s.req('PUT', { on: false });
  expect(Object.keys(s.told()).filter((n) => n.startsWith('mcp__profile__'))).toEqual([]);
  await s.req('PUT', { on: true });
  expect(s.told()).toHaveProperty('mcp__profile__open_tab');
  await s.pick(null);
  expect(s.told()).not.toHaveProperty('mcp__profile__open_tab');
});

it('独立环境撞上 Google 不让登录：结果里带那句提示；普通登录页不带', async () => {
  const s = await rig();
  const go = (url: string) => s.hub.call('browser', 'browser_navigate', { url });
  expect((await go('https://accounts.google.com/v3/signin/identifier')).text).not.toContain(GOOGLE_REFUSED);
  expect((await go('https://accounts.google.com/v3/signin/rejected?flow=x')).text).toContain(GOOGLE_REFUSED);
});

it('登录窗口里落到 Google 拦截页：那一行换成提示、页面刷新；离开就恢复', async () => {
  const s = await rig({ window: true });
  await s.req('POST', { open: true }, '/window');
  const state = async () => (await s.view()).window?.state;
  const normal = await state();
  const before = s.events.length;
  s.pages(['https://a.com/', 'https://accounts.google.com/v3/signin/rejected']);
  expect((await s.view()).window).toMatchObject({ state: 'Google 不允许在此窗口登录，请改用「你的 Chrome」', warn: true });
  expect(s.events.length).toBe(before + 1);
  s.pages(['https://accounts.google.com/v3/signin/identifier']);
  expect(await state()).toBe(normal);
  s.pages(['https://accounts.google.com/v3/signin/rejected']);
  await s.req('POST', { open: false }, '/window');
  await s.req('POST', { open: true }, '/window');
  expect(await state()).toBe(normal);
});

it('认页那个地址：口令对才出页面、不用登录看板，不对 404；设置接口照样要登录', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cpc-'));
  testConfig(dataDir, 'http://127.0.0.1:9');
  const home = fakeHome();
  const chrome = new ChromeDesk();
  const profiles = new Profiles(chrome.lines, home.scan, WAIT);
  const mac = fakeDesktop();
  const core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake' }, port: 0, output: () => {}, desktop: mac, chrome, profiles,
    mcpBuiltins: (ledger) => [{ name: 'browser', label: '浏览器', ...fakeBrowser }, profileBuiltin(dataDir, () => sitesOf(ledger), profiles)] });
  cleanups.push(() => core.close());
  const board = await boardClient(dataDir, core.port);
  const headers = { 'Content-Type': 'application/json' };
  expect((await board('/api/settings/browser', { method: 'PUT', headers, body: JSON.stringify({ profile: WORK }) })).status).toBe(200);
  expect((await board('/api/settings/browser/profile', { method: 'POST', headers, body: JSON.stringify({ action: 'connect' }) })).status).toBe(200);
  const path = new URL(present(mac.state.profiles.at(-1)?.url)).pathname;
  // 不带看板的登录。
  const bare = (p: string) => fetch(`http://yuan.localhost:${core.port}${p}`);
  const page = await bare(path);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('正在连接');
  expect((await bare('/profile/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  expect((await bare('/api/settings/browser')).status).toBe(401);
  // 扩展从 core 自己的端口连进来，看到那一页就认下。
  const ext = await plug(core.port, chrome.lines, 'ext-work');
  ext.seed(present(mac.state.profiles.at(-1)?.url));
  await waitFor(() => profiles.desk.connected);
  await delay(50);
  expect((await bare(path)).status).toBe(404);
});

it.each([['没选 Profile', false], ['选了并已连接', true]])('扩展连着时关停 core（%s）：干净退出、运行锁删掉、没有没接住的异常', async (_name, picked) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cps-'));
  testConfig(dataDir, 'http://127.0.0.1:9');
  const chrome = new ChromeDesk();
  const profiles = new Profiles(chrome.lines, fakeHome().scan, WAIT);
  // 上次已经选过、认过。
  if (picked) {
    const ledger = new Ledger(dataDir);
    setSetting(ledger, 'browser.profile', WORK);
    setSetting(ledger, 'browser.links', { [WORK]: 'ext-work' });
    ledger.close();
  }
  // 不带外部工具：关它们要花时间，断线事件会赶在关账本之前处理完，就看不出问题了。
  const core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake' }, port: 0, output: () => {}, desktop: fakeDesktop(), chrome, profiles });
  let closed = false;
  cleanups.push(() => (closed ? undefined : core.close()));
  await plug(core.port, chrome.lines, 'ext-work');
  expect(profiles.desk.connected).toBe(picked);
  const lock = join(dataDir, 'run/core.lock');
  expect(existsSync(lock)).toBe(true);
  const thrown: unknown[] = [];
  const note = (e: unknown) => thrown.push(e);
  process.on('uncaughtException', note); process.on('unhandledRejection', note);
  cleanups.push(() => { process.off('uncaughtException', note); process.off('unhandledRejection', note); });
  closed = true;
  await core.close();
  // 断线事件比 close() 回来得晚：等线断完再看。
  await waitFor(() => chrome.lines.all.size === 0);
  await delay(50);
  expect(thrown).toEqual([]);
  expect(existsSync(lock)).toBe(false);
});
