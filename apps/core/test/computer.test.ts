import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { dump } from 'js-yaml';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { BrowserSites, ComputerApp, ComputerAppsResponse, ComputerResponse } from '@yuan/shared';
import { computerBuiltin } from '../src/agent/mcp-computer.ts';
import { helperOf } from '../src/computer/helper.ts';
import { browserGuard } from '../src/agent/mcp-browser.ts';
import type { PermissionAsk } from '../src/agent/brain/types.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { appList, mountComputer, appsOf } from '../src/settings/computer.ts';
import { change, type SettingsDeps } from '../src/settings/http.ts';
import type { Live } from '../src/settings/store.ts';
import { testConfig } from './helpers.ts';
import { yuanFixture } from './agent-helpers.ts';
import { externalToolExecutor, WorkerTools } from '../src/workers/worker-tools.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const FAKE = fileURLToPath(new URL('./fakes/fake-computer-helper.mjs', import.meta.url));
const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
// probe 和 status 由测试进程自己跑假助手，靠环境变量控制。
beforeEach(() => { delete process.env.FAKE_PROBE; delete process.env.FAKE_SCREEN; delete process.env.FAKE_AX; });

const live = { config: testConfig('/tmp', 'http://127.0.0.1:9'), workers: { workers: {} }, watchdog: { budget: { tokens: null } } } as unknown as Live;
const CALC: ComputerApp = { bundle: 'com.apple.calculator', name: '计算器' };
const NOTES = 'com.apple.Notes';
const MEMO: ComputerApp = { bundle: NOTES, name: '备忘录' };

type Node = { d: number; ref: string; role: string; name: string; value: string; act: boolean; at?: number[] };
async function rig(opts: { ask?: ComputerApp[]; yaml?: boolean; on?: boolean; tree?: Node[]; allow?: boolean | 'always'; sites?: BrowserSites['rules'] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cp-'));
  mkdirSync(join(dataDir, 'config'));
  if (opts.yaml) writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: {} }));
  // 设置接口只认数据目录里编好的那个助手，把假的放在那里。
  mkdirSync(join(dataDir, 'run'));
  const [bin] = helperOf(dataDir) as [string];
  copyFileSync(FAKE, bin); chmodSync(bin, 0o755);
  // 先问我的名单和真入口一样，每次现从设置表读。
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  if (opts.ask) change({ ledger, live, emit: () => undefined } as unknown as SettingsDeps, 'computer.ask', opts.ask);
  // hub 只给自带服务透传 PATH、HOME、LANG，FAKE_TREE 靠 env 命令塞进助手；改写这个文件就是界面变了。
  const treeFile = join(dataDir, 'tree.json');
  const setTree = (nodes: Node[]) => writeFileSync(treeFile, JSON.stringify(nodes));
  if (opts.tree) setTree(opts.tree);
  const verbLog = join(dataDir, 'verbs.jsonl'); writeFileSync(verbLog, '');
  // 当前网址同样靠文件改：主人自己换了页就改写它。
  const pageFile = join(dataDir, 'page'); writeFileSync(pageFile, '');
  const setPage = (url: string) => writeFileSync(pageFile, url);
  // 系统的文件选择框开没开，也靠文件改。
  const panelFile = join(dataDir, 'panel'); writeFileSync(panelFile, '');
  const setPanel = (state: '' | 'open' | 'after-press') => writeFileSync(panelFile, state);
  const helper = ['/usr/bin/env', `FAKE_LOG=${verbLog}`, `FAKE_PAGE=${pageFile}`, `FAKE_PANEL=${panelFile}`, ...(opts.tree ? [`FAKE_TREE=${treeFile}`] : []), process.execPath, FAKE];
  // 助手实际做过的动作；name、probe 是闸门现问的，不算。
  const verbs = () => readFileSync(verbLog, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[])[0] as string).filter((v) => !['name', 'probe', 'cursor', 'cursor-to'].includes(v));
  const calls = (verb: string) => readFileSync(verbLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((l) => l[0] === verb).map((l) => l.slice(1));
  const browser: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [BROWSER], page: true, guard: browserGuard(() => ({ default: 'allow', rules: [] })) };
  const asks: PermissionAsk[] = [];
  const hub: McpHub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined,
    approve: async (ask) => { asks.push(ask); return opts.allow ? { allow: true, reason: '', ...(opts.allow === 'always' && { always: true as const }) } : { allow: false, reason: '主人拒绝了。' }; }, builtins: [browser, computerBuiltin(dataDir, appList(ledger), () => ({ default: 'allow', rules: opts.sites ?? [] }), helper)] });
  cleanups.push(() => hub.close());
  if (opts.on !== false) await hub.connect('computer');
  return { hub, dataDir, ledger, setTree, setPage, setPanel, asks, verbs, calls };
}
const gate = (hub: McpHub, tool: string, args: object) => hub.gate('computer', tool, args);

it('电脑操控默认是关的、没有工具；同时带着的浏览器照样默认开', async () => {
  const { hub } = await rig({ on: false });
  expect(hub.servers().find((s) => s.name === 'computer')).toMatchObject({ state: 'off', tools: [] });
  expect(hub.servers().find((s) => s.name === 'browser')).toMatchObject({ state: 'on' });
  expect(hub.catalog().some((t) => t.server === 'computer')).toBe(false);
});

it('打开后列出十三个工具；screenshot 带一张图', async () => {
  const { hub } = await rig();
  expect(hub.catalog().filter((t) => t.server === 'computer').map((t) => t.name).sort()).toEqual(['click', 'click_element', 'hand_over_files', 'key', 'list_apps', 'list_browsers', 'open_app', 'open_url', 'screenshot', 'scroll', 'type_into', 'type_text', 'ui_tree']);
  const r = await hub.call('computer', 'screenshot', { app: CALC.bundle });
  expect(r.isError).toBe(false);
  expect(r.images).toHaveLength(1);
  expect(r.images?.[0]).toMatchObject({ mimeType: 'image/png', data: expect.any(String) });
});

it('应用在「先问我」里：进门要问（话里是应用名），批过就不再问，去了别的应用再回来也不问；换应用要问', async () => {
  const { hub } = await rig({ ask: [CALC, MEMO] });
  const first = gate(hub, 'open_app', { app: CALC.bundle });
  expect(first).toMatchObject({ enter: expect.stringContaining('计算器'), card: 'app' });
  expect(first?.enter).not.toContain(CALC.bundle);
  await hub.call('computer', 'open_app', { app: CALC.bundle });
  expect(gate(hub, 'screenshot', { app: CALC.bundle })).toBeNull();
  expect(gate(hub, 'screenshot', { app: NOTES })).toMatchObject({ enter: expect.stringContaining('备忘录'), card: 'app' });
  await hub.call('computer', 'open_app', { app: NOTES });
  expect(gate(hub, 'screenshot', { app: CALC.bundle })).toBeNull();
  expect(gate(hub, 'screenshot', { app: NOTES })).toBeNull();
});

it('别的应用直接用，看和点都不问；存密码的两个没改过名单时先问', async () => {
  const { hub } = await rig();
  expect(gate(hub, 'screenshot', { app: CALC.bundle })).toBeNull();
  expect(gate(hub, 'type_text', { app: CALC.bundle, text: '1' })).toBeNull();
  expect(gate(hub, 'list_apps', {})).toBeNull();
  for (const app of ['com.apple.Passwords', 'com.apple.keychainaccess']) expect(gate(hub, 'screenshot', { app }), app).toMatchObject({ enter: expect.any(String), card: 'app' });
});

it('点的地方底下写着「发送」是往外发，写着「付款」是花钱，读不出字、元也看不出来要问，不在目标窗口上就停', async () => {
  const { hub } = await rig();
  const click = (effect = 'none') => gate(hub, 'click', { app: CALC.bundle, x: 10, y: 20, effect });
  process.env.FAKE_PROBE = 'AXButton 发送';
  expect(click()).toMatchObject({ floor: 'external_send' });
  process.env.FAKE_PROBE = 'AXButton 付款';
  expect(click()).toMatchObject({ floor: 'spend' });
  process.env.FAKE_PROBE = '';
  expect(click('unsure')).toMatchObject({ floor: 'external_send', forced: true });
  process.env.FAKE_PROBE = 'none';
  expect(click()).toMatchObject({ block: expect.any(String) });
});

it('工人调「先问我」里的应用：不执行，出一张「应用」卡；批过以后不再出', async () => {
  const { hub, ledger } = await rig({ ask: [CALC] });
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','算账','g','running','{}','now','now')").run();
  const wt = new WorkerTools({ hub: () => hub, ledger, event: () => undefined, update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: mkdtempSync('/tmp/yt-'), allow: ['computer'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  const r = await client.callTool({ name: 'computer__open_app', arguments: { app: CALC.bundle } });
  expect(JSON.stringify(r)).toContain('点头');
  const cards = ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all().map((c) => JSON.parse((c as { detail: string }).detail) as Record<string, unknown>);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ category: 'app', tool: 'computer.open_app', args: { app: CALC.bundle } });
  // 批过这个应用，后面读不出字的点击、新建这类组合键都直接做。
  await externalToolExecutor(() => hub)({ detail: cards[0], ticket: { id: 'tkt-1', title: '整理笔记' } } as never);
  process.env.FAKE_PROBE = '';
  for (const combo of ['cmd+n', 'space']) expect(JSON.stringify(await client.callTool({ name: 'computer__key', arguments: { app: CALC.bundle, combo, effect: 'none' } })), combo).not.toContain('点头');
  expect(ledger.db.prepare("SELECT count(*) AS n FROM approvals WHERE action='worker_permission'").get()).toEqual({ n: 1 });
});

// 界面元素：假助手的树由测试给，改写它就是界面变了。
const win = (name = '聊天'): Node => ({ d: 0, ref: 'w0', role: 'window', name, value: '', act: false });
const el = (i: number, role: string, name: string): Node => ({ d: 1, ref: `w0.${i}`, role, name, value: '', act: true });
const chat = (send = '发送'): Node[] => [win(), el(0, 'textbox', '消息'), el(1, 'button', send), el(2, 'link', '帮助')];
const refOf = (text: string, needle: string) => text.split('\n').find((l) => l.includes(needle))?.match(/\[ref=([^\]]+)\]/)?.[1] as string;
const snapOf = (text: string) => text.match(/\[ref=(s\d+):/)?.[1];
const wechat = 'com.tencent.xinWeChat';

it('ui_tree 一行一个元素，带 ref，按钮、输入框、链接各是各的角色词', async () => {
  const { hub } = await rig({ tree: chat() });
  const r = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(r.isError).toBe(false);
  const lines = r.text.split('\n');
  expect(lines).toHaveLength(4);
  expect(lines[0]).toMatch(/^- window "聊天" \[ref=s\d+:w0\]$/);
  expect(lines[1]).toMatch(/^ {2}- textbox "消息" \[ref=s\d+:w0\.0\]$/);
  expect(lines[2]).toMatch(/^ {2}- button "发送" \[ref=s\d+:w0\.1\]$/);
  expect(lines[3]).toMatch(/^ {2}- link "帮助" \[ref=s\d+:w0\.2\]$/);
});

it('click_element 做完带回新界面：说清只是系统收下，新 ref 当场能用，旧 ref 作废', async () => {
  const { hub, verbs } = await rig({ tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t1.text, '"发送"') });
  expect(r.isError).toBe(false);
  expect(JSON.parse(r.text.split('\n')[0] as string)).toMatchObject({ status: 'accepted', press: 'accepted', retry: false, note: expect.stringContaining('系统收下了') });
  expect(snapOf(r.text)).not.toBe(snapOf(t1.text));
  const next = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(r.text, '"帮助"') });
  expect(next.isError).toBe(false);
  const old = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(r.text, '"帮助"') });
  expect(old.isError).toBe(true);
  expect(old.text).toContain('过期');
  expect(verbs().filter((v) => v === 'press')).toHaveLength(2);
});

it('type_into：回读一致是 verified，回车提交是 accepted，两种都带回能接着用的新界面', async () => {
  const { hub } = await rig({ tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  const plain = await hub.call('computer', 'type_into', { app: wechat, ref: refOf(t1.text, '"消息"'), text: '你好' });
  expect(plain.isError).toBe(false);
  expect(plain.text).toContain('"status":"verified"');
  const sent = await hub.call('computer', 'type_into', { app: wechat, ref: refOf(plain.text, '"消息"'), text: '你好', submit: true, effect: 'none' });
  expect(sent.isError).toBe(false);
  expect(JSON.parse(sent.text.split('\n')[0] as string)).toMatchObject({ status: 'accepted', set: 'verified', confirm: 'accepted', note: expect.any(String) });
  expect((await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(sent.text, '"帮助"') })).isError).toBe(false);
});

// 前台那几样要先过闸门（绑定目标），和元、工人走的一样。
const act = (hub: McpHub, tool: string, args: object) => {
  const bound = { ...args };
  hub.gate('computer', tool, bound);
  return hub.call('computer', tool, bound);
};
const shotId = (text: string) => (JSON.parse(text.split('\n')[0] as string) as { shot: string }).shot;

it('click、key、type_text、scroll（刚看的是截图）做完带回新截图，拿新编号能接着点', async () => {
  const { hub } = await rig();
  let id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  const steps: [string, object][] = [['click', {}], ['key', { combo: 'tab', effect: 'none' }], ['type_text', { text: '你好' }], ['scroll', { direction: 'down' }], ['click', {}]];
  for (const [tool, more] of steps) {
    const r = await act(hub, tool, { app: wechat, ...(tool === 'click' && { x: 10, y: 20, element: '下一页', effect: 'none', shot: id }), ...more });
    expect(r.isError, `${tool} ${r.text}`).toBe(false);
    expect(r.images, tool).toHaveLength(1);
    expect(r.text, tool).toContain('"status":"accepted"');
    expect(shotId(r.text), tool).not.toBe(id);
    id = shotId(r.text);
  }
});

it('scroll（刚看的是 ui_tree）做完带回新界面，新 ref 能接着用；不问主人', async () => {
  const { hub } = await rig({ tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  const args = { app: wechat, direction: 'down', ref: refOf(t1.text, '"发送"') };
  expect(gate(hub, 'scroll', args)).toBeNull();
  const r = await act(hub, 'scroll', args);
  expect(r.isError).toBe(false);
  expect(r.images).toBeUndefined();
  expect(snapOf(r.text)).not.toBe(snapOf(t1.text));
  expect((await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(r.text, '"帮助"') })).isError).toBe(false);
});

it('用上一份树的引用再调：被拒，要先重新 ui_tree', async () => {
  const { hub } = await rig({ tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  const old = refOf(t1.text, '"发送"');
  await hub.call('computer', 'ui_tree', { app: wechat });
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: old });
  expect(r).toMatchObject({ isError: true });
  expect(r.text).toContain('这份引用过期了，先 ui_tree');
});

it('界面变了（同一位置的元素换了名字）：被拒，要先重新 ui_tree', async () => {
  const { hub, setTree } = await rig({ tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  setTree(chat('转发'));
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t1.text, '"发送"') });
  expect(r).toMatchObject({ isError: true });
  expect(r.text).toContain('界面变了，先 ui_tree');
});

it('界面里只有窗口、没有可操作元素：让改用截图和坐标点', async () => {
  const { hub } = await rig({ tree: [win()] });
  const only = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(only.text).toContain('改用 screenshot 看图、click 按坐标点');
});

it('应用不在当前桌面（树是空的）：让先 open_app，还不行就问主人', async () => {
  const { hub, setTree } = await rig({ tree: [win()] });
  setTree([]);
  const none = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(none.text).toContain('这个应用现在没有窗口在当前桌面上，先 open_app 把它打开再 ui_tree');
});

it('按元素点：按钮写着「发送」是往外发，写着「付款」是花钱，链接和不提交的填字不拦', async () => {
  const { hub, setTree } = await rig({ tree: chat() });
  const g = (tool: string, ref: string, more: object = {}) => gate(hub, tool, { app: wechat, ref, ...(tool === 'click_element' && { effect: 'none' }), ...more });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(g('click_element', refOf(t1.text, '"发送"'))).toMatchObject({ floor: 'external_send' });
  expect(g('click_element', refOf(t1.text, '"帮助"'))).toBeNull();
  expect(g('type_into', refOf(t1.text, '"消息"'), { text: '你好' })).toBeNull();
  setTree(chat('付款'));
  const t2 = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(g('click_element', refOf(t2.text, '"付款"'))).toMatchObject({ floor: 'spend' });
});

it('应用在「先问我」里：ui_tree 和 click_element 进门要问，卡是「应用」', async () => {
  const { hub } = await rig({ ask: [MEMO], tree: chat() });
  const t1 = await hub.call('computer', 'ui_tree', { app: wechat });
  expect(gate(hub, 'ui_tree', { app: 'com.apple.Notes' })).toMatchObject({ enter: expect.stringContaining('备忘录'), card: 'app' });
  expect(gate(hub, 'click_element', { app: 'com.apple.Notes', effect: 'none', ref: refOf(t1.text, '"帮助"') })).toMatchObject({ enter: expect.stringContaining('备忘录'), card: 'app' });
});

// 设置接口：挂在真的 hub 和账本上，助手是数据目录里那份假的。
async function settings(withComputer = true) {
  const r = withComputer ? await rig() : await rigWithout();
  const { ledger } = r;
  const app = new Hono();
  const deps = { dataDir: r.dataDir, mcp: r.hub, ledger, live, emit: () => undefined } as unknown as SettingsDeps;
  mountComputer(app, deps);
  const req = async (method: string, path = '', body?: object) => {
    const res = await app.request(`/api/settings/computer${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    return { status: res.status, body: await res.json() as ComputerResponse & ComputerAppsResponse & { error?: string } };
  };
  return { ...r, ledger, req, deps, app };
}
async function rigWithout() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-cp-'));
  mkdirSync(join(dataDir, 'config'));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  const ledger = new Ledger(dataDir); cleanups.push(() => ledger.close());
  return { hub, dataDir, ledger };
}

it('设置页：回开关状态、两项系统权限（名字和状态词）、操作前需要确认的应用默认是存密码的两个；没带这台是 404', async () => {
  const s = await settings();
  const r = await s.req('GET');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ state: 'on', titles: { apps: '操作前需要确认的应用' }, apps: [{ name: '密码' }, { name: '钥匙串访问' }], permissions: [{ id: 'screen', label: '屏幕录制', state: '已授予' }, { id: 'accessibility', label: '辅助功能', state: '已授予' }] });
  expect((await (await settings(false)).req('GET')).status).toBe(404);
});

it('设置页：存先问我的应用后读得回来，闸门立刻按新名单判', async () => {
  const s = await settings();
  expect(gate(s.hub, 'screenshot', { app: CALC.bundle })).toBeNull();
  const put = await s.req('PUT', '', { apps: [CALC] });
  expect(put.status).toBe(200);
  expect(put.body.apps).toMatchObject([CALC]);
  expect((await s.req('GET')).body.apps).toMatchObject([CALC]);
  expect(gate(s.hub, 'screenshot', { app: CALC.bundle })).toMatchObject({ enter: expect.any(String) });
});

it('设置页：开关跟着变，关着时工具没了', async () => {
  const s = await settings();
  expect((await s.req('PUT', '', { on: false })).body.state).toBe('off');
  expect((await s.req('GET')).body.state).toBe('off');
  expect(s.hub.catalog().some((t) => t.server === 'computer')).toBe(false);
  expect((await s.req('PUT', '', { on: true })).body.state).toBe('on');
  expect(s.hub.catalog().some((t) => t.server === 'computer')).toBe(true);
});

it('设置页：给出本机全部应用，带在不在跑；已在名单里的也给，由看板去挑', async () => {
  const s = await settings();
  await s.req('PUT', '', { apps: [MEMO] });
  expect((await s.req('GET', '/apps')).body.apps).toEqual([{ ...CALC, running: true }, { ...MEMO, running: false }, { name: '微信', bundle: 'com.tencent.xinWeChat', running: true }]);
});

it('设置页：应用图标是 PNG，几处同时要只画一次、画过的不再画；没装的 404，编的 bundle 400', async () => {
  const s = await settings(); const log = join(s.dataDir, 'icons.jsonl');
  process.env.FAKE_LOG = log; cleanups.push(() => { delete process.env.FAKE_LOG; });
  const icon = (bundle: string) => s.app.request(`/api/settings/computer/apps/${bundle}/icon`);
  const both = await Promise.all([icon(CALC.bundle), icon(CALC.bundle)]); both.push(await icon(CALC.bundle));
  for (const r of both) {
    expect(r.status).toBe(200); expect(r.headers.get('content-type')).toBe('image/png'); expect(r.headers.get('cache-control')).toContain('max-age=');
    expect(Buffer.from(await r.arrayBuffer()).subarray(1, 4).toString()).toBe('PNG');
  }
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([JSON.stringify(['icon', CALC.bundle, join(s.dataDir, 'run/app-icons', `${CALC.bundle}.png`)])]);
  expect((await icon('com.example.none')).status).toBe(404);
  expect((await icon('..%2F..%2Fledger')).status).toBe(400);
});

it('设置页：系统权限没给时那一项是未授予，带「前往授权」', async () => {
  process.env.FAKE_SCREEN = '0';
  const s = await settings();
  const perms = (await s.req('GET')).body.permissions;
  expect(perms?.find((p) => p.id === 'screen')).toMatchObject({ granted: false, state: '未授予', action: '前往授权' });
  expect(perms?.find((p) => p.id === 'accessibility')).toMatchObject({ granted: true, state: '已授予' });
});

// 回车提交：可能是搜索也可能是发送，听元照界面说；界面上写着花钱、发送的字先算。
const ENTER_TREE: Node[] = [win(), el(0, 'textbox', '消息'), el(1, 'searchbox', '搜索'), el(2, 'textbox', '付款金额')];
const turn = (ownerAsked?: (s: string) => boolean) => ({ config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal }, ...(ownerAsked && { ownerAsked }) }) as unknown as ToolEnv;
const agentCall = async (hub: McpHub, name: string, args: object, env = turn()) => {
  const tool = hub.tools(env).find((t) => t.name === `mcp__computer__${name}`);
  if (!tool) throw new Error(`没有工具 ${name}`);
  const r = await tool.execute('1' as never, args as never, undefined as never) as { content: { text: string }[] };
  return r.content[0]?.text ?? '';
};

it('按回车：元说是搜索、开网址这类就不问，说会发出去、会花钱、看不出来的要问', async () => {
  const { hub } = await rig();
  const k = (combo: string, effect: string) => gate(hub, 'key', { app: wechat, combo, effect });
  for (const combo of ['return', 'Enter', 'cmd+return', 'shift+ENTER']) {
    expect(k(combo, 'none'), combo).toBeNull();
    expect(k(combo, 'send'), combo).toMatchObject({ floor: 'external_send' });
    expect(k(combo, 'spend'), combo).toMatchObject({ floor: 'spend' });
    expect(k(combo, 'unsure'), combo).toMatchObject({ floor: 'external_send', forced: true });
  }
  for (const combo of ['tab', 'cmd+a', 'cmd++', 'a']) expect(k(combo, 'none'), combo).toBeNull();
});

it('往输入框填字并回车：元说会发出去要问，说不会就不问，没说退回去补；搜索框和不回车的不用说', async () => {
  const { hub } = await rig({ tree: ENTER_TREE });
  const t = (await hub.call('computer', 'ui_tree', { app: wechat })).text;
  const g = (ref: string, more: object = { submit: true }) => gate(hub, 'type_into', { app: wechat, ref, text: '你好', ...more });
  expect(g(refOf(t, '"消息"'), { submit: true, effect: 'send' })).toMatchObject({ floor: 'external_send' });
  expect(g(refOf(t, '"消息"'), { submit: true, effect: 'none' })).toBeNull();
  expect(g(refOf(t, '"消息"'))).toEqual({ block: '没写 effect，补上再调' });
  expect(g(refOf(t, '"搜索"'))).toBeNull();
  expect(g('s1:w9.9')?.block).toContain('过期');
  expect(g(refOf(t, '"消息"'), {})).toBeNull();
});

it('元按回车发消息：出卡，拒了就没按；主人这次的原话认得就不出卡直接按；tab 不出卡', async () => {
  const { hub, asks } = await rig();
  // 元看得到 key 有 asked 这一项，才填得了主人原话；截图没有。
  const has = (name: string) => 'asked' in ((hub.tools(turn()).find((t) => t.name === `mcp__computer__${name}`)?.parameters as { properties: object }).properties);
  expect([has('key'), has('screenshot')]).toEqual([true, false]);
  const refused = await agentCall(hub, 'key', { app: wechat, effect: 'send', combo: 'return' });
  expect(refused).toContain('没有执行 computer.key');
  expect(asks).toMatchObject([{ tool: 'mcp__computer__key' }]);
  expect(refused).not.toContain('posted');

  const said = turn((s) => s === '把消息发出去');
  expect(await agentCall(hub, 'key', { app: wechat, effect: 'send', combo: 'return', asked: '把消息发出去' }, said)).toContain('"key":"posted"');
  expect(asks).toHaveLength(1);
  // 编的原话不算。
  expect(await agentCall(hub, 'key', { app: wechat, effect: 'send', combo: 'return', asked: '随便编的一句' }, said)).toContain('没有执行 computer.key');
  expect(asks).toHaveLength(2);

  expect(await agentCall(hub, 'key', { app: wechat, effect: 'none', combo: 'tab' })).toContain('"key":"posted"');
  expect(asks).toHaveLength(2);
});

it('主人批了：回车真的按下去', async () => {
  const { hub, asks } = await rig({ allow: true });
  expect(await agentCall(hub, 'key', { app: wechat, effect: 'send', combo: 'return' })).not.toContain('没有执行');
  expect(asks).toHaveLength(1);
});

it('填字回车碰上花钱字：按花钱算，主人原话也不放行，每次出卡', async () => {
  const { hub, asks } = await rig({ tree: ENTER_TREE });
  const t = (await hub.call('computer', 'ui_tree', { app: wechat })).text;
  const pay = refOf(t, '"付款金额"');
  expect(gate(hub, 'type_into', { app: wechat, ref: pay, text: '100', submit: true, effect: 'none' })).toMatchObject({ floor: 'spend' });
  const out = await agentCall(hub, 'type_into', { app: wechat, ref: pay, text: '100', submit: true, effect: 'none', asked: '付款' }, turn(() => true));
  expect(out).toContain('没有执行 computer.type_into');
  expect(asks).toHaveLength(1);
});

it('浏览器按回车同一套', async () => {
  const { hub } = await rig();
  await hub.call('browser', 'browser_navigate', { url: 'https://ok.com/' });
  expect(hub.gate('browser', 'browser_press_key', { key: 'Enter', effect: 'send' })).toMatchObject({ floor: 'external_send' });
  expect(hub.gate('browser', 'browser_press_key', { key: 'Enter', effect: 'none' })).toBeNull();
});

it('工人按回车发消息：同样不执行、出「往外发」卡；tab 直接过', async () => {
  const { hub, ledger } = await rig();
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','发消息','g','running','{}','now','now')").run();
  const wt = new WorkerTools({ hub: () => hub, ledger, event: () => undefined, update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: mkdtempSync('/tmp/yt-'), allow: ['computer'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  const cards = () => ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all().map((c) => JSON.parse((c as { detail: string }).detail) as Record<string, unknown>);

  const tab = await client.callTool({ name: 'computer__key', arguments: { app: wechat, effect: 'none', combo: 'tab' } });
  expect(JSON.stringify(tab)).not.toContain('点头');
  expect(cards()).toHaveLength(0);

  const enter = await client.callTool({ name: 'computer__key', arguments: { app: wechat, effect: 'send', combo: 'return' } });
  expect(JSON.stringify(enter)).toContain('点头');
  expect(cards()).toHaveLength(1);
  expect(cards()[0]).toMatchObject({ category: 'external_send', tool: 'computer.key', args: { app: wechat, effect: 'send', combo: 'return' } });
});

it.each(['unsupported', 'failed', 'timeout'])('已写入但 Confirm %s，禁止重放', async (confirm) => {
  const { hub } = await rig({ tree: [{ ...win(), confirm } as Node, ...chat().slice(1)] });
  const ref = refOf((await hub.call('computer', 'ui_tree', { app: wechat })).text, '消息');
  const act = () => hub.call('computer', 'type_into', { app: wechat, ref, text: '你好', submit: true, effect: 'none' });
  expect(JSON.parse((await act()).text)).toMatchObject({ status: 'partial', set: 'verified', confirm, retry: false });
  expect((await act()).text).toContain('过期');
});

it('空树、同名换窗、助手失败后原引用都不能复活', async () => {
  const { hub, setTree } = await rig({ tree: chat() });
  const read = () => hub.call('computer', 'ui_tree', { app: wechat });
  for (const change of ['empty', 'window', 'failure']) {
    const ref = refOf((await read()).text, '消息');
    setTree(change === 'empty' ? [] : change === 'failure' ? [win()] : [{ ...win(), target: '123:1:8' } as Node, ...chat().slice(1)]);
    const act = () => hub.call('computer', 'type_into', { app: wechat, ref, text: '你好' });
    if (change === 'empty') await read();
    else expect((await act()).isError).toBe(true);
    setTree(chat());
    expect((await act()).text).toContain('过期');
  }
});

it('审批后焦点改变、空探测和旧截图都不投递', async () => {
  const { hub } = await rig();
  const args = { app: wechat, combo: 'space', effect: 'none' };
  process.env.FAKE_PROBE = 'AXButton 发送';
  expect(gate(hub, 'key', args)?.floor).toBe('external_send');
  process.env.FAKE_PROBE = 'AXButton 付款';
  expect((await hub.call('computer', 'key', JSON.parse(JSON.stringify(args)))).isError).toBe(true);
  expect(gate(hub, 'key', { app: wechat, effect: 'none', combo: 'cmd+return' })?.floor).toBe('spend');
  process.env.FAKE_PROBE = 'none';
  expect(gate(hub, 'key', { app: wechat, effect: 'none', combo: 'return' })?.block).toBeTruthy();
  delete process.env.FAKE_PROBE;
  const shot = () => hub.call('computer', 'screenshot', { app: wechat });
  const id = JSON.parse((await shot()).text).shot;
  expect(id).toBeTruthy();
  await shot();
  const click = { app: wechat, x: 5, y: 10, shot: id, element: '下一页', effect: 'none' };
  gate(hub, 'click', click);
  expect((await hub.call('computer', 'click', click)).text).toContain('截图过期');
});

it('元从工具入口搜索一次，收到部分完成后原 ref 不能重放', async () => {
  const { hub, asks } = await rig({ tree: [{ ...win(), confirm: 'unsupported' } as Node, el(0, 'searchbox', '搜索')] });
  const tree = await agentCall(hub, 'ui_tree', { app: wechat });
  const args = { app: wechat, ref: refOf(tree, '搜索'), text: '周末', submit: true };
  const result = await agentCall(hub, 'type_into', args);
  expect(result).toContain('禁止整步重放');
  expect(result).toContain('"set":"verified"');
  expect(result).toContain('"confirm":"unsupported"');
  expect(result).toContain('"retry":false');
  expect(asks).toHaveLength(0);
  expect((await hub.call('computer', 'type_into', args)).text).toContain('过期');
});

it('全选、新建、关窗这类组合键不问', async () => {
  const { hub } = await rig();
  const k = (combo: string) => gate(hub, 'key', { app: wechat, combo, effect: 'none' });
  for (const combo of ['cmd+a', 'cmd+c', 'cmd+v', 'cmd+x', 'cmd+z', 'cmd+f', 'cmd+s', 'cmd+shift+z', 'cmd++', 'cmd+n', 'cmd+w', 'cmd+shift+s']) expect(k(combo), combo).toBeNull();
});

it('元说这一下只在本机里动：读不出字的点击、⌘N 这类组合键、空格都不问；说会发、会花钱、看不出来的要问', async () => {
  const { hub } = await rig();
  const click = (effect: string) => gate(hub, 'click', { app: wechat, x: 10, y: 20, element: '画布上的圆角矩形', effect });
  const key = (combo: string, effect: string) => gate(hub, 'key', { app: wechat, combo, effect });
  process.env.FAKE_PROBE = '';
  expect(click('none')).toBeNull();
  expect(key('cmd+n', 'none')).toBeNull();
  expect(key('space', 'none')).toBeNull();
  expect(click('send')).toMatchObject({ floor: 'external_send' });
  expect(click('send')?.forced).toBeUndefined();
  expect(click('spend')).toMatchObject({ floor: 'spend' });
  expect(click('unsure')).toMatchObject({ floor: 'external_send', forced: true });
  expect(key('cmd+n', 'send')).toMatchObject({ floor: 'external_send' });
  expect(key('cmd+n', 'unsure')).toMatchObject({ floor: 'external_send', forced: true });
});

it('没说这一下会怎样：退回去让它补，不出卡', async () => {
  const { hub, asks } = await rig({ allow: true });
  expect(await agentCall(hub, 'key', { app: wechat, combo: 'cmd+n' })).toContain('没写 effect');
  expect(asks).toEqual([]);
});

it('界面上写着的字不听元说的：说了 none 照样要问', async () => {
  const { hub } = await rig({ tree: chat() });
  const none = (tool: string, args: object) => gate(hub, tool, { app: wechat, effect: 'none', ...args });
  process.env.FAKE_PROBE = 'button 发送';
  expect(none('click', { x: 10, y: 20, element: '图标' })).toMatchObject({ floor: 'external_send' });
  expect(none('key', { combo: 'space' })).toMatchObject({ floor: 'external_send' });
  process.env.FAKE_PROBE = 'button 付款';
  expect(none('click', { x: 10, y: 20, element: '图标' })).toMatchObject({ floor: 'spend' });
  expect(none('key', { combo: 'return' })).toMatchObject({ floor: 'spend' });
  delete process.env.FAKE_PROBE;
  const t = (await hub.call('computer', 'ui_tree', { app: wechat })).text;
  expect(none('click_element', { ref: refOf(t, '"发送"') })).toMatchObject({ floor: 'external_send' });
});

it('按元素点没名字的按钮：元说只在本机里动就不问，看不出来、会发的要问', async () => {
  const { hub } = await rig({ tree: [win(), el(0, 'button', ''), el(1, 'link', '帮助')] });
  const t = (await hub.call('computer', 'ui_tree', { app: wechat })).text;
  const g = (needle: string, more: object) => gate(hub, 'click_element', { app: wechat, effect: 'none', ref: refOf(t, needle), ...more });
  expect(g('- button', { effect: 'none' })).toBeNull();
  expect(g('- button', { effect: 'unsure' })).toMatchObject({ floor: 'external_send', forced: true });
  expect(g('"帮助"', { effect: 'send' })).toMatchObject({ floor: 'external_send' });
});

it('在「先问我」的应用里连着画图：只在进门时出一张卡，卡上说人话、带「始终允许」', async () => {
  const { hub, asks, verbs, ledger } = await rig({ ask: [MEMO], allow: true });
  process.env.FAKE_PROBE = '';
  await agentCall(hub, 'key', { app: NOTES, effect: 'none', combo: 'cmd+n' });
  const id = shotId((await hub.call('computer', 'screenshot', { app: NOTES })).text);
  await agentCall(hub, 'click', { app: NOTES, effect: 'none', x: 10, y: 20, element: '画布', shot: id });
  await agentCall(hub, 'key', { app: NOTES, effect: 'none', combo: 'cmd+shift+g' });
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ detail: '在备忘录里按 ⌘N', always: '始终允许备忘录' });
  expect(verbs().filter((v) => v !== 'shot')).toEqual(['key', 'click', 'key']);
  // 只点「批」，名单不变。
  expect(appsOf(ledger)).toEqual([MEMO]);
});

it('进门卡上点「始终允许」：这一步照做，应用从名单里拿掉，和设置里删的一样', async () => {
  const { hub, asks, verbs, ledger } = await rig({ allow: 'always', ask: [CALC, MEMO] });
  expect(await agentCall(hub, 'key', { app: NOTES, effect: 'none', combo: 'cmd+n' })).toContain('"key":"posted"');
  expect(verbs()).toContain('key');
  expect(asks).toHaveLength(1);
  expect(appsOf(ledger)).toEqual([CALC]);
  expect(gate(hub, 'screenshot', { app: NOTES })).toBeNull();
});

it('发送、付款的卡没有「始终允许」：每次都要他点头', async () => {
  const { hub, asks } = await rig();
  await agentCall(hub, 'key', { app: wechat, effect: 'send', combo: 'return' });
  expect(asks).toMatchObject([{ detail: '在微信里按 回车' }]);
  expect(asks[0]?.always).toBeUndefined();
});

it('空格：焦点是输入框不问，是「发送」按钮要问，读不出、元也看不出来的也问', async () => {
  const { hub } = await rig();
  const space = (effect = 'none') => gate(hub, 'key', { app: wechat, combo: 'space', effect });
  expect(space()).toBeNull();
  process.env.FAKE_PROBE = 'button 发送';
  expect(space()).toMatchObject({ floor: 'external_send' });
  process.env.FAKE_PROBE = '';
  expect(space('unsure')).toMatchObject({ floor: 'external_send' });
});

it('点读不出字、元也看不出来的地方：主人事先说过也出卡，卡上是哪个应用点什么，带截图和要点的位置', async () => {
  const { hub, asks, verbs } = await rig();
  process.env.FAKE_PROBE = '';
  const id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  const out = await agentCall(hub, 'click', { app: wechat, effect: 'unsure', x: 100, y: 150, element: '右下角图标', shot: id, asked: '点右下角图标' }, turn(() => true));
  expect(out).toContain('没有执行 computer.click');
  expect(asks).toHaveLength(1);
  expect(asks[0]).toMatchObject({ tool: 'mcp__computer__click', detail: '在微信里点「右下角图标」', shot: { data: expect.stringMatching(/^iVBOR/), x: 12.5, y: 25 } });
  expect(verbs()).not.toContain('click');
  expect(verbs()).not.toContain('front');
});

it('读得出字的点击照旧：普通的地方直接点，主人原话认得的「发送」也直接点，都不出卡、不切窗口', async () => {
  const { hub, asks, verbs } = await rig();
  const id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  const first = await agentCall(hub, 'click', { app: wechat, effect: 'none', x: 10, y: 20, element: '草稿框', shot: id });
  const next = /"shot":"([^"]+)"/.exec(first)?.[1] as string;
  process.env.FAKE_PROBE = 'button 发送';
  await agentCall(hub, 'click', { app: wechat, effect: 'none', x: 10, y: 20, element: '发送按钮', shot: next, asked: '发出去' }, turn(() => true));
  expect(asks).toEqual([]);
  expect(verbs().filter((v) => v === 'click')).toHaveLength(2);
  expect(verbs()).not.toContain('front');
});

it('读不出字、模型说点的是付款按钮：按花钱算', async () => {
  const { hub } = await rig();
  process.env.FAKE_PROBE = '';
  expect(gate(hub, 'click', { app: wechat, x: 10, y: 20, element: '付款按钮', effect: 'none' })).toMatchObject({ floor: 'spend' });
});

it('主人批了的点击：直接在后台点，不把应用切到最前', async () => {
  const { hub, asks, verbs } = await rig({ allow: true });
  process.env.FAKE_PROBE = '';
  const id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  const out = await agentCall(hub, 'click', { app: wechat, effect: 'unsure', x: 100, y: 150, element: '右下角图标', shot: id });
  expect(out).toContain('"click":"posted"');
  expect(asks).toHaveLength(1);
  expect(verbs()).toEqual(['shot', 'click', 'shot']);
});

it('工人的按键卡批了以后代按：也不切到最前', async () => {
  const { hub, ledger, verbs } = await rig();
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','发消息','g','running','{}','now','now')").run();
  const wt = new WorkerTools({ hub: () => hub, ledger, event: () => undefined, update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: mkdtempSync('/tmp/yt-'), allow: ['computer'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  await client.callTool({ name: 'computer__key', arguments: { app: wechat, effect: 'send', combo: 'return' } });
  expect(verbs()).not.toContain('key');
  const card = ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").get() as { detail: string };
  await externalToolExecutor(() => hub)({ detail: JSON.parse(card.detail) as Record<string, unknown>, ticket: { id: 'tkt-1', title: '整理笔记' } } as never);
  expect(verbs()).toEqual(['key', 'shot']);
});

it('照着过期截图点：直接让重截，不出卡让主人白批', async () => {
  process.env.FAKE_PROBE = '';
  const { hub, asks } = await rig({ allow: true });
  const id = JSON.parse((await hub.call('computer', 'screenshot', { app: wechat })).text).shot as string;
  await hub.call('computer', 'screenshot', { app: wechat });
  expect(await agentCall(hub, 'click', { app: wechat, effect: 'unsure', x: 10, y: 20, element: '图标', shot: id })).toContain('截图过期');
  expect(asks).toHaveLength(0);
});

// —— 元的光标、主人自己的浏览器 ——
const CHROME: ComputerApp = { bundle: 'com.google.Chrome', name: 'Google Chrome' };
const cursorAt = (calls: string[][]) => calls.map(([line]) => JSON.parse(line as string) as { x?: number; y?: number; window: number });

it('元一看哪扇窗，光标就到那扇里待着；点之前先走到那儿：按元素走到元素正中，按坐标走到截图上那一点', async () => {
  const { hub, calls } = await rig({ tree: [win(), { ...el(0, 'link', '帮助'), at: [640, 300] }] });
  const t = await hub.call('computer', 'ui_tree', { app: wechat });
  await expect.poll(() => cursorAt(calls('cursor-to'))).toEqual([{ window: 7 }]);
  await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t.text, '"帮助"') });
  const id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  await act(hub, 'click', { app: wechat, effect: 'none', x: 10, y: 20, element: '下一页', shot: id });
  // 假助手的窗口左上角在 (100, 50)。
  expect(cursorAt(calls('cursor-to')).filter((c) => c.x !== undefined)).toMatchObject([{ x: 640, y: 300, window: 7 }, { x: 110, y: 70, window: 7 }]);
});

it('open_app 默认在后台开；带 front 才切到最前', async () => {
  const { hub, verbs } = await rig();
  await hub.call('computer', 'open_app', { app: wechat });
  await hub.call('computer', 'open_app', { app: wechat, front: true });
  expect(verbs()).toEqual(['open', 'front']);
});

it('认浏览器：不带 app 只说有哪些、哪个最近在用，不问；带 app 才看窗口和网址，进门要问', async () => {
  const { hub } = await rig({ ask: [CHROME] });
  expect(gate(hub, 'list_browsers', {})).toBeNull();
  const all = await hub.call('computer', 'list_browsers', {});
  expect(all.text).toContain('"recent":true');
  expect(all.text).not.toContain('docs.example.com');
  expect(gate(hub, 'list_browsers', { app: CHROME.bundle })).toMatchObject({ enter: expect.any(String), card: 'app' });
  expect((await hub.call('computer', 'list_browsers', { app: CHROME.bundle })).text).toContain('docs.example.com');
  expect((await hub.call('computer', 'list_browsers', { app: NOTES })).isError).toBe(true);
});

it('再开网址就在元自己那扇窗里换，主人点过名的窗口不拿来换', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const app = CHROME.bundle;
  for (const url of ['https://a.example/', 'https://b.example/']) await hub.call('computer', 'open_url', { app, url });
  // 主人自己的窗口点过名，也不会拿来换网址。
  await hub.call('computer', 'ui_tree', { app, window: 41 });
  await hub.call('computer', 'open_url', { app, url: 'https://c.example/' });
  expect(calls('open').map((c) => c.slice(1))).toEqual([['https://a.example/', ''], ['https://b.example/', '77'], ['https://c.example/', '77']]);
});

it('open_url 新开的那扇窗：之后读界面、截图、按键都认它；点名别的窗口就换过去', async () => {
  const { hub, calls } = await rig({ tree: chat() });
  const app = CHROME.bundle;
  const opened = await hub.call('computer', 'open_url', { app, url: 'https://ok.example/' });
  expect(opened.isError, opened.text).toBe(false);
  expect(refOf(opened.text, '"帮助"')).toBeTruthy();
  await hub.call('computer', 'screenshot', { app });
  await act(hub, 'key', { app, effect: 'none', combo: 'tab' });
  expect(calls('shot').map((c) => c[2])).toEqual(['77', '77']);
  expect(calls('key')[0]).toEqual([app, 'tab', '123:1:77', expect.any(String)]);
  await hub.call('computer', 'ui_tree', { app, window: 41 });
  await hub.call('computer', 'ui_tree', { app });
  expect(calls('tree').map((c) => c[3])).toEqual(['77', '41', '41']);
  expect((await hub.call('computer', 'open_url', { app, url: 'file:///etc/hosts' })).isError).toBe(true);
});

it('主人的浏览器也按网站权限：不许去的不打开、主人自己换到那儿也不给内容；先问的批过才给', async () => {
  const { hub, setPage, asks, verbs } = await rig({ tree: chat(), allow: true, sites: [{ site: 'bank.example', mode: 'block' }, { site: 'mail.example', mode: 'ask' }] });
  const app = CHROME.bundle;
  expect(gate(hub, 'open_url', { app, url: 'https://www.bank.example/' })).toMatchObject({ block: expect.stringContaining('bank.example') });
  setPage('https://bank.example/account');
  const blocked = await agentCall(hub, 'ui_tree', { app });
  expect(blocked).toContain('主人不许去');
  expect(blocked).not.toContain('帮助');
  expect(await agentCall(hub, 'key', { app, effect: 'none', combo: 'tab' })).toContain('没有执行');
  expect(verbs()).not.toContain('key');
  setPage('https://mail.example/inbox');
  expect(await agentCall(hub, 'ui_tree', { app })).not.toContain('帮助');
  expect(asks).toHaveLength(0);
  expect(await agentCall(hub, 'ui_tree', { app })).toContain('帮助');
  expect(asks).toHaveLength(1);
  expect(await agentCall(hub, 'ui_tree', { app })).toContain('- Page URL: https://mail.example/inbox');
  expect(asks).toHaveLength(1);
});

// —— 系统的文件选择框：停手，交给主人 ——
const upPage = (): Node[] => [win('上传页'), el(0, 'button', '上传')];
const handFiles = (...names: [string, string?][]) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-hand-')));
  return names.map(([name, body]) => { const p = join(dir, name); writeFileSync(p, body ?? 'a,b\n'); return p; });
};
const handOver = async (hub: McpHub, paths: string[]) => {
  const r = await hub.call('computer', 'hand_over_files', { app: wechat, paths });
  return { bad: r.isError === true, ...(JSON.parse(r.text) as { status: string; reason: string; ask: string; files: object[] }) };
};

it('点了上传按钮弹出系统选择框：回的是要主人接手，不是错误，只有一段 JSON', async () => {
  const { hub, setPanel } = await rig({ tree: upPage() });
  const t = await hub.call('computer', 'ui_tree', { app: wechat });
  setPanel('after-press');
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t.text, '"上传"') });
  expect(r.isError, r.text).toBe(false);
  expect(JSON.parse(r.text)).toMatchObject({ status: 'needs_owner', reason: 'file_panel', app: wechat, next: expect.stringContaining('hand_over_files') });
});

it('选择框开着时按坐标点、按键、打字：不投递、不出卡，指向 hand_over_files', async () => {
  const { hub, setPanel, asks, verbs } = await rig({ allow: true });
  const id = shotId((await hub.call('computer', 'screenshot', { app: wechat })).text);
  setPanel('open');
  for (const [tool, args] of [['click', { x: 10, y: 20, element: '打开', effect: 'none', shot: id }], ['key', { combo: 'return', effect: 'none' }], ['type_text', { text: '/tmp/a' }]] as const) {
    const out = await agentCall(hub, tool, { app: wechat, ...args });
    expect(out, tool).toContain('文件选择框');
    expect(out, tool).toContain('hand_over_files');
  }
  expect(verbs()).toEqual(['shot']);
  expect(asks).toEqual([]);
});

it('hand_over_files：回绝对路径、名字、大小和能直接念给主人的一句话（没有换行），多个文件全列出', async () => {
  const { hub } = await rig();
  const [csv, big] = handFiles(['结果.csv'], ['model.bin', 'x'.repeat(1258292)]) as [string, string];
  const one = await handOver(hub, [csv]);
  expect(one).toMatchObject({ bad: false, status: 'needs_owner', files: [{ path: csv, name: '结果.csv', bytes: 4, size: '1 KB' }] });
  expect(one.ask).toContain(csv);
  const two = await handOver(hub, [csv, big]);
  expect(two.files).toMatchObject([{ path: csv }, { path: big, bytes: 1258292, size: '1.2 MB' }]);
  expect(two.ask).toContain(csv);
  expect(two.ask).toContain(big);
  expect(two.ask).not.toContain('\n');
});

it('hand_over_files：文件不存在就拒绝，话里带路径', async () => {
  const { hub } = await rig();
  const [csv] = handFiles(['a.csv']) as [string];
  const gone = `${csv}.没有`;
  expect(await handOver(hub, [csv, gone])).toMatchObject({ bad: true, status: 'rejected', reason: expect.stringContaining(gone) });
});

it('hand_over_files：密钥文件和元自己的数据不交，工人目录里做出来的文件能交', async () => {
  const { hub, dataDir } = await rig();
  const [env] = handFiles(['.env', 'KEY=1']) as [string];
  expect(await handOver(hub, [env])).toMatchObject({ bad: true, status: 'rejected', reason: expect.stringContaining('密钥') });
  expect(await handOver(hub, [join(dataDir, 'ledger.db')])).toMatchObject({ bad: true, status: 'rejected', reason: expect.stringContaining('元自己的数据') });
  const tree = join(dataDir, 'worktrees', 'tkt-1');
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, 'out.zip'), 'zip');
  expect(await handOver(hub, [join(tree, 'out.zip')])).toMatchObject({ bad: false, status: 'needs_owner' });
});

it('hand_over_files 只告诉主人：应用在「先问我」里也不出卡，也不动那个应用', async () => {
  const { hub, asks, verbs } = await rig({ ask: [{ bundle: wechat, name: '微信' }] });
  expect(await agentCall(hub, 'hand_over_files', { app: wechat, paths: handFiles(['a.csv']) })).toContain('needs_owner');
  expect(asks).toEqual([]);
  expect(verbs()).toEqual([]);
});

it('选择框开着就请主人在框里选，没开就请他拖进上传区', async () => {
  const { hub, setPanel } = await rig();
  const paths = handFiles(['a.csv']);
  const dropped = await handOver(hub, paths);
  expect(dropped).toMatchObject({ reason: 'drop_zone', ask: expect.stringContaining('上传区') });
  expect(dropped.ask).toContain('拖进 微信 里的上传区，弹出了文件选择框就在框里选：');
  // 还没看过界面就弹出来的框，也认得出。
  setPanel('open');
  expect(await handOver(hub, paths)).toMatchObject({ reason: 'file_panel', ask: expect.stringContaining('弹出的文件选择框里选') });
});

it('选择框关掉以后（下一次 ui_tree 正常），照常能点，也不再说框开着', async () => {
  const { hub, setPanel, verbs } = await rig({ tree: upPage() });
  setPanel('open');
  expect(JSON.parse((await hub.call('computer', 'ui_tree', { app: wechat })).text)).toMatchObject({ reason: 'file_panel' });
  setPanel('');
  const t = await hub.call('computer', 'ui_tree', { app: wechat });
  const r = await hub.call('computer', 'click_element', { app: wechat, effect: 'none', ref: refOf(t.text, '"上传"') });
  expect(r.isError, r.text).toBe(false);
  expect(verbs()).toContain('press');
  expect(await handOver(hub, handFiles(['a.csv']))).toMatchObject({ reason: 'drop_zone' });
});

it('open_url 的说明里带着选路提示', async () => {
  const { hub } = await rig();
  expect(hub.catalog().find((t) => t.name === 'open_url')?.description).toContain('官方命令行');
});

it('hand_over_files 的 next 说明主人看不到返回，要把完整路径写出来', async () => {
  const { hub } = await rig();
  const r = await hub.call('computer', 'hand_over_files', { app: wechat, paths: handFiles(['a.csv']) });
  const { next } = JSON.parse(r.text) as { next: string };
  expect(next).toContain('主人看不到这个返回');
  expect(next).toContain('完整路径');
});

// 整轮：模型调完 hand_over_files 回一句话，看主人实际收到什么。
async function handoverTurn(paths: string[], said: string) {
  const { hub } = await rig();
  const f = yuanFixture({ toolFactories: [hub.tools] });
  f.fake.plan.push({ toolCalls: [{ name: 'mcp__computer__hand_over_files', arguments: { app: wechat, paths } }] }, { text: said });
  f.say('把文件传上去');
  await f.yuan.settled();
  // 工具确实调到了、结果回给了模型。
  expect(f.fake.requests).toHaveLength(2);
  expect(f.fake.requests[1]?.body).toMatch(/needs_owner|rejected/);
  return { hub, reply: f.replies().map((e) => (e as { text: string }).text), archive: JSON.stringify(f.archive()) };
}
const askOf = async (hub: McpHub, paths: string[]) => (await handOver(hub, paths)).ask;

it('回话没写是哪个文件：core 把要主人做的那句话连完整路径补在末尾', async () => {
  const paths = handFiles(['结果.csv']);
  const { hub, reply } = await handoverTurn(paths, '好了叫我');
  const ask = await askOf(hub, paths);
  expect(ask).toContain(paths[0]);
  expect(reply).toEqual([`好了叫我\n\n${ask}`]);
});

it('回话已经写了完整路径：不再重复补', async () => {
  const paths = handFiles(['结果.csv']);
  const said = `请把 ${paths[0]} 拖进去，好了叫我`;
  expect((await handoverTurn(paths, said)).reply).toEqual([said]);
});

it('模型一个字没说：回复就是那句话，不是一个 👍', async () => {
  const paths = handFiles(['结果.csv']);
  const { hub, reply, archive } = await handoverTurn(paths, 'NO_REPLY');
  expect(reply).toEqual([await askOf(hub, paths)]);
  expect(archive).not.toContain('👍');
});

it('文件不存在被拒：回话原样，不补', async () => {
  const [csv] = handFiles(['a.csv']) as [string];
  expect((await handoverTurn([`${csv}.没有`], '没找到这个文件')).reply).toEqual(['没找到这个文件']);
});
