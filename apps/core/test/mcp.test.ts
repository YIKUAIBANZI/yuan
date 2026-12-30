import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import { dump, load } from 'js-yaml';
import type { PermissionAsk } from '../src/agent/brain/types.ts';
import { permitVerb } from '../src/agent/brain/permits.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { browserRig, rules, toolEnv } from './browser-rig.ts';

const fake = fileURLToPath(new URL('./fakes/fake-mcp-server.ts', import.meta.url));
const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const hubs: McpHub[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const h of hubs.splice(0)) await h.close(); for (const c of cleanups.splice(0)) await c(); });

const setup = (yaml: string | object | undefined) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-'));
  mkdirSync(join(dataDir, 'config'));
  if (yaml !== undefined) writeFileSync(join(dataDir, 'config/mcp.yaml'), typeof yaml === 'string' ? yaml : dump(yaml));
  return dataDir;
};
const start = async (dataDir: string, env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dataDir }) => {
  const logs: object[] = [];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env, log: (e) => logs.push(e), approve: async () => ({ allow: false, reason: '' }) });
  hubs.push(hub);
  return { hub, logs, tools: hub.tools(turnEnv) };
};
const good = { servers: { fake: { command: process.execPath, args: [fake] } } };
const call = async (tools: { name: string; execute: (...a: never[]) => Promise<unknown> }[], name: string, args: object) => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`没有工具 ${name}`);
  const r = await tool.execute('1' as never, args as never, undefined as never) as { content: { text: string }[] };
  return r.content[0]?.text ?? '';
};

it('连上、列出工具、调用拿结果（包数据块）', async () => {
  const { tools } = await start(setup(good));
  expect(tools.map((t) => t.name).sort()).toEqual(['mcp__fake__boom', 'mcp__fake__echo', 'mcp__fake__env']);
  const out = await call(tools, 'mcp__fake__echo', { text: '你好' });
  expect(out).toBe('<yuan_data kind="mcp:fake">\necho: 你好\n</yuan_data>');
});

it('isError 写明失败，不抛', async () => {
  const { tools } = await start(setup(good));
  const out = await call(tools, 'mcp__fake__boom', {});
  expect(out).toContain('调用失败：炸了');
});

it('mcp.yaml 不存在：没有工具；写坏了：记一行，没有工具；连不上的服务跳过', async () => {
  expect((await start(setup(undefined))).tools).toEqual([]);
  const bad = await start(setup('servers: [1, 2'));
  expect(bad.tools).toEqual([]);
  expect(bad.logs).toHaveLength(1);
  const wrongShape = await start(setup({ servers: { x: { args: [] } } }));
  expect(wrongShape.tools).toEqual([]);
  const mixed = await start(setup({ servers: { ...good.servers, nope: { command: '/nonexistent/binary' } } }));
  expect(mixed.tools).toHaveLength(3);
  expect(mixed.logs).toMatchObject([{ type: 'mcp_server_failed', server: 'nope' }]);
});

it('子进程环境没有 core 的密钥，只有白名单和 yaml 里写的', async () => {
  const dir = setup({ servers: { fake: { ...good.servers.fake, env: { ONLY_FOR_FAKE: '1' } } } });
  const { tools } = await start(dir, { PATH: process.env.PATH, HOME: dir, LANG: 'zh_CN.UTF-8', YUAN_SECRET_X: 's', YUAN_TEST_KEY: 'k' });
  const keys = (await call(tools, 'mcp__fake__env', {})).split('\n')[1]?.split(',') ?? [];
  expect(keys).not.toContain('YUAN_SECRET_X');
  expect(keys).not.toContain('YUAN_TEST_KEY');
  expect(keys).toContain('ONLY_FOR_FAKE');
  expect(keys).toContain('LANG');
});

const turnEnv = { config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;

it('元调「先问我」的工具：先出卡，没批不执行，批了才执行；直接用的不出卡；yaml 里点名的也要先问', async () => {
  const asks: PermissionAsk[] = []; let allow = false;
  const notes = (ask: string[]) => {
    const dataDir = setup(undefined); const log = join(dataDir, 'calls.jsonl'); writeFileSync(log, '');
    writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { notes: { command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: log }, ask } } }));
    return { dataDir, called: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  };
  const open = async (dataDir: string) => {
    const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => {}, approve: async (ask) => { asks.push(ask); return { allow, reason: allow ? '批了' : '主人拒绝了。' }; } });
    hubs.push(hub);
    return hub.tools(turnEnv);
  };

  const plain = notes([]); const tools = await open(plain.dataDir);
  expect(await call(tools, 'mcp__notes__send_message', { to: '小王', text: '晚上见' })).toContain('没有执行 notes.send_message');
  expect(plain.called()).toEqual([]);
  expect(asks).toMatchObject([{ brain: '元', channel: 'web', turnId: 'turn-1', tool: 'mcp__notes__send_message', detail: '{"to":"小王","text":"晚上见"}' }]);
  expect(permitVerb(asks[0]?.tool ?? '')).toBe('用 notes.send_message');
  allow = true;
  expect(await call(tools, 'mcp__notes__send_message', { to: '小王', text: '晚上见' })).toContain('send_message');
  expect(plain.called()).toHaveLength(1);
  await call(tools, 'mcp__notes__create_note', { title: '周报' });
  expect(asks).toHaveLength(2);
  expect(plain.called()).toHaveLength(2);

  // 参数太长截断。
  const named = notes(['create_note']); const gated = await open(named.dataDir);
  allow = false;
  await call(gated, 'mcp__notes__create_note', { title: '长'.repeat(500) });
  expect(asks).toHaveLength(3);
  expect(asks[2]?.detail).toContain('长'.repeat(500));
  expect(named.called()).toEqual([]);
});

it('远程写法：yaml 里的链接和请求头真连上本机的 Streamable HTTP 服务', async () => {
  const seen: (string | undefined)[] = [];
  const web = new Hono();
  web.all('/mcp', async (ctx) => {
    seen.push(ctx.req.header('authorization'));
    const server = new McpServer({ name: 'weather', version: '1' });
    server.registerTool('get_weather', { description: '查天气' }, () => ({ content: [{ type: 'text' as const, text: '晴' }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(ctx.req.raw);
  });
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => new Promise((r) => srv.close(r))); });
  const { tools } = await start(setup({ servers: { weather: { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer tok-remote-77' } } } }));
  expect(tools.map((t) => t.name)).toEqual(['mcp__weather__get_weather']);
  expect(seen).toContain('Bearer tok-remote-77');
  expect(await call(tools, 'mcp__weather__get_weather', {})).toContain('晴');
});

it('元用浏览器点「发送」：先出卡，不批不执行', async () => {
  const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
  const dataDir = setup(undefined); const log = join(dataDir, 'calls.jsonl'); writeFileSync(log, '');
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { browser: { command: process.execPath, args: [BROWSER], env: { FAKE_BROWSER_LOG: log, FAKE_BROWSER_DIR: dataDir } } } }));
  const asks: PermissionAsk[] = [];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => {}, approve: async (ask) => { asks.push(ask); return { allow: false, reason: '主人拒绝了。' }; } });
  hubs.push(hub);
  const tools = hub.tools(turnEnv);
  const called = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;

  await call(tools, 'mcp__browser__browser_navigate', { url: 'http://x/' });
  expect(await call(tools, 'mcp__browser__browser_click', { target: 'e5' })).toContain('button "发送" [ref=e4]');
  expect(asks).toEqual([]);
  expect(await call(tools, 'mcp__browser__browser_click', { element: '发送', target: 'e4' })).toContain('没有执行 browser.browser_click');
  expect(asks).toMatchObject([{ tool: 'mcp__browser__browser_click' }]);
  expect(called()).toBe(2);
});

it('元点「发送」时主人原话认得：不出卡直接点，asked 不转给服务；不认照旧出卡；asked 只给可能要批的工具', async () => {
  const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
  const dataDir = setup(undefined); const log = join(dataDir, 'calls.jsonl'); writeFileSync(log, '');
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { browser: { command: process.execPath, args: [BROWSER], env: { FAKE_BROWSER_LOG: log, FAKE_BROWSER_DIR: dataDir } } } }));
  const asks: PermissionAsk[] = [];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => {}, approve: async (ask) => { asks.push(ask); return { allow: false, reason: '主人拒绝了。' }; } });
  hubs.push(hub);
  const tools = hub.tools({ ...turnEnv, ownerAsked: (s: string) => s === '把评论发出去' } as ToolEnv);
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown> });
  const hasAsked = (name: string) => 'asked' in ((tools.find((t) => t.name === name)?.parameters as { properties: object }).properties);
  expect(['browser_click', 'browser_type', 'browser_snapshot', 'browser_navigate'].map((n) => hasAsked(`mcp__browser__${n}`))).toEqual([true, true, false, false]);

  await call(tools, 'mcp__browser__browser_navigate', { url: 'http://x/' });
  await call(tools, 'mcp__browser__browser_click', { element: '发送', target: 'e4', asked: '把评论发出去' });
  expect(asks).toEqual([]);
  expect(calls().at(-1)).toEqual({ tool: 'browser_click', args: { element: '发送', target: 'e4' } });

  expect(await call(tools, 'mcp__browser__browser_click', { element: '发送', target: 'e4', asked: '随便编的一句' })).toContain('没有执行 browser.browser_click');
  expect(asks).toHaveLength(1);
  expect(calls()).toHaveLength(2);
});

// 自带的那台用假笔记服务顶：命令行由 core 给，文件里只记开关。
const builtin: Builtin = { name: 'notes', label: '笔记', command: process.execPath, args: [NOTES] };
const open = async (dataDir: string, builtins?: Builtin[]) => {
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => {}, approve: async () => ({ allow: false, reason: '' }), ...(builtins && { builtins }) });
  hubs.push(hub);
  return hub;
};
const yamlOf = (dataDir: string) => load(readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8')) as { servers: Record<string, Record<string, unknown>> };

it('自带的服务没有 mcp.yaml 也默认开着，带名字、列得出工具，不写文件', async () => {
  const dataDir = setup(undefined);
  const hub = await open(dataDir, [builtin]);
  expect(hub.servers()).toMatchObject([{ name: 'notes', label: '笔记', state: 'on' }]);
  expect(hub.servers()[0]?.tools.map((t) => t.info.name).sort()).toEqual(['create_note', 'search_notes', 'send_message']);
  expect(existsSync(join(dataDir, 'config/mcp.yaml'))).toBe(false);
});

it('断开自带的：文件只记 builtin 和 off，不记命令行；重启仍关着，再连就回来', async () => {
  const dataDir = setup(undefined);
  const first = await open(dataDir, [builtin]);
  await first.disconnect('notes');
  expect(yamlOf(dataDir).servers.notes).toEqual({ builtin: true, off: true });
  await first.close();

  const again = await open(dataDir, [builtin]);
  expect(again.servers()).toMatchObject([{ name: 'notes', state: 'off', tools: [] }]);
  expect(await again.connect('notes')).toEqual({});
  expect(again.servers()).toMatchObject([{ name: 'notes', state: 'on' }]);
  expect(again.servers()[0]?.tools).toHaveLength(3);
});

it('自带的某个工具改成先问：重启后还是要先问', async () => {
  const dataDir = setup(undefined);
  const first = await open(dataDir, [builtin]);
  first.setMode('notes', ['create_note'], 'ask');
  await first.close();

  const again = await open(dataDir, [builtin]);
  expect(again.catalog().find((t) => t.name === 'create_note')?.gate).not.toBeNull();
  expect(again.catalog().find((t) => t.name === 'search_notes')?.gate).toBeNull();
});

it('主人在 mcp.yaml 里已有同名服务：用主人那台，不是自带的', async () => {
  const dataDir = setup({ servers: { browser: { command: process.execPath, args: [fake] } } });
  const hub = await open(dataDir, [{ ...builtin, name: 'browser' }]);
  const [s] = hub.servers();
  expect(s).toMatchObject({ name: 'browser', state: 'on', spec: { command: process.execPath, args: [fake] } });
  expect(s?.label).toBeUndefined();
  expect(s?.tools.map((t) => t.info.name).sort()).toEqual(['boom', 'echo', 'env']);
});

it('文件里记着自带的、这次没给：列表里没有它', async () => {
  const dataDir = setup({ servers: { browser: { builtin: true } } });
  const hub = await open(dataDir);
  expect(hub.servers()).toEqual([]);
});

// 自带浏览器按网站定权限：假浏览器 + 真的 browserGuard。
const nav = (hub: McpHub, url: string) => hub.gate('browser', 'browser_navigate', { url });
const go = (hub: McpHub, url: string) => hub.call('browser', 'browser_navigate', { url });

it('去「直接用」的站：不拦不问', async () => {
  const r = await browserRig(rules([['a.com', 'allow']], 'ask')); hubs.push(r.hub);
  expect(nav(r.hub, 'https://a.com/x')).toBeNull();
});

it('去「先问我」的站：进门问一次，站内别的工具不再问；去别的站再回来又问', async () => {
  const r = await browserRig(rules([['a.com', 'ask']])); hubs.push(r.hub);
  expect(nav(r.hub, 'https://a.com/')).toMatchObject({ enter: expect.stringContaining('a.com') });
  await go(r.hub, 'https://a.com/');
  expect(nav(r.hub, 'https://a.com/other')).toBeNull();
  expect(r.hub.gate('browser', 'browser_click', { target: 'e5' })).toBeNull();
  await go(r.hub, 'https://b.com/');
  expect(nav(r.hub, 'https://a.com/')).toMatchObject({ enter: expect.any(String) });
});

it('「不许去」的站：去不了；已经在里面时别的工具也被拦，但能退出来、能去别的站', async () => {
  const r = await browserRig(rules([['bad.com', 'block']])); hubs.push(r.hub);
  expect(nav(r.hub, 'https://bad.com/')).toMatchObject({ block: expect.stringContaining('bad.com') });
  expect((await go(r.hub, 'https://bad.com/')).isError).toBe(true);
  expect(r.calls()).toEqual([]);
  r.setSites(rules([]));
  await go(r.hub, 'https://bad.com/');
  r.setSites(rules([['bad.com', 'block']]));
  expect(r.hub.gate('browser', 'browser_click', { target: 'e5' })).toMatchObject({ block: expect.any(String) });
  expect(r.hub.gate('browser', 'browser_snapshot', {})).toMatchObject({ block: expect.any(String) });
  expect(r.hub.gate('browser', 'browser_navigate_back', {})).toBeNull();
  expect(nav(r.hub, 'https://ok.com/')).toBeNull();
});

it('元进「先问我」的站：就算带了对得上的 asked 也出卡，批了才去', async () => {
  const r = await browserRig(rules([['a.com', 'ask']]), false); hubs.push(r.hub);
  const tools = r.hub.tools(toolEnv((s) => s === '去 a.com 看看'));
  const out = await call(tools, 'mcp__browser__browser_navigate', { url: 'https://a.com/', asked: '去 a.com 看看' });
  expect(out).toContain('没有执行 browser.browser_navigate');
  expect(r.asks).toMatchObject([{ tool: 'mcp__browser__browser_navigate', detail: expect.stringContaining('a.com') }]);
  expect(r.calls()).toEqual([]);

  const ok = await browserRig(rules([['a.com', 'ask']]), true); hubs.push(ok.hub);
  await call(ok.hub.tools(toolEnv()), 'mcp__browser__browser_navigate', { url: 'https://a.com/' });
  expect(ok.asks).toHaveLength(1);
  expect(ok.calls().map((c) => c.tool)).toEqual(['browser_navigate']);
});

it('元去「不许去」的站：不出卡不执行，返回里有那句话', async () => {
  const r = await browserRig(rules([['bad.com', 'block']])); hubs.push(r.hub);
  const out = await call(r.hub.tools(toolEnv()), 'mcp__browser__browser_navigate', { url: 'https://bad.com/' });
  expect(out).toContain('主人不许去 bad.com');
  expect(r.asks).toEqual([]);
  expect(r.calls()).toEqual([]);
});

it('点「发送」又赶上进先问的站：只出一张卡', async () => {
  const r = await browserRig(rules([])); hubs.push(r.hub);
  await go(r.hub, 'https://a.com/');
  await go(r.hub, 'https://b.com/');
  await r.hub.call('browser', 'browser_navigate_back', {}); // 页回到 a.com，上次落点是 b.com
  r.setSites(rules([['a.com', 'ask']]));
  expect(r.hub.gate('browser', 'browser_click', { element: '发送', target: 'e4' })).toMatchObject({ floor: 'external_send', enter: expect.stringContaining('a.com') });
  await call(r.hub.tools(toolEnv()), 'mcp__browser__browser_click', { element: '发送', target: 'e4' });
  expect(r.asks).toHaveLength(1);
});

const CONFIRM = fileURLToPath(new URL('./fakes/fake-confirm-mcp.ts', import.meta.url));
const confirming = async (ask: string[], allow: boolean) => {
  const dataDir = setup({ servers: { gmail: { command: process.execPath, args: [CONFIRM], ask } } });
  const asks: PermissionAsk[] = []; const logs: object[] = [];
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: (e) => logs.push(e),
    approve: async (a) => { asks.push(a); return { allow, reason: '主人拒绝了。' }; } });
  hubs.push(hub);
  return { hub, asks, logs, tools: hub.tools(turnEnv) };
};

it('服务在调用当中要确认（Gmail 删信）：出卡问主人，批了才做，不批不做；没批的 hub.call 只回要问什么', async () => {
  const no = await confirming([], false);
  expect(await call(no.tools, 'mcp__gmail__trash_thread', { threadId: 't1' })).toContain('没有执行 gmail.trash_thread');
  expect(no.asks).toMatchObject([{ tool: 'mcp__gmail__trash_thread', detail: '确认这一步？\n{"threadId":"t1"}' }]);
  expect(no.logs.some((l) => (l as { action?: string }).action === 'accept')).toBe(false);
  const { hub, asks, logs, tools } = await confirming([], true);
  expect(await call(tools, 'mcp__gmail__trash_thread', { threadId: 't1' })).toContain('"action":"accept"');
  expect(asks).toHaveLength(1);
  // 工人和批了以后代调都走 hub.call。
  expect(await hub.call('gmail', 'trash_thread', { threadId: 't2' })).toMatchObject({ isError: true, unsent: true, ask: '确认这一步？\n{"threadId":"t2"}' });
  const r = await hub.call('gmail', 'trash_thread', { threadId: 't2' }, undefined, undefined, { approved: true });
  expect(r).toMatchObject({ isError: false });
  expect(JSON.parse(r.text)).toEqual({ action: 'accept', content: {} });
  expect(logs).toContainEqual({ type: 'mcp_elicitation', server: 'gmail', action: 'accept' });
});

it('确认表里有勾选框和默认值：必填的勾上、默认值照填，选填的不编', async () => {
  const { hub } = await confirming([], false);
  const r = await hub.call('gmail', 'create_filter', { from: 'a@b.c' }, undefined, undefined, { approved: true });
  expect(JSON.parse(r.text)).toEqual({ action: 'accept', content: { confirm: true, label: '收件箱' } });
});

it('先问我的：主人批了只出一张卡，服务要的确认元替他点；没批不执行，服务也没被问', async () => {
  const yes = await confirming(['trash_thread'], true);
  expect(await call(yes.tools, 'mcp__gmail__trash_thread', { threadId: 't1' })).toContain('"action":"accept"');
  expect(yes.asks).toHaveLength(1);
  const no = await confirming(['trash_thread'], false);
  expect(await call(no.tools, 'mcp__gmail__trash_thread', { threadId: 't1' })).toContain('没有执行 gmail.trash_thread');
  expect(no.logs.filter((l) => (l as { type: string }).type === 'mcp_elicitation')).toEqual([]);
});

it('确认表要主人自己写字：不编，回绝并记下缺哪一项', async () => {
  const { hub, logs } = await confirming([], false);
  const r = await hub.call('gmail', 'set_reply', {});
  expect(r.isError).toBe(true);
  expect(JSON.parse(r.text)).toEqual({ action: 'decline' });
  expect(logs).toContainEqual({ type: 'mcp_elicitation', server: 'gmail', action: 'decline', reason: '要主人填 reply_text' });
});

it('外接浏览器截图后不能用失去上下文的发送引用', async () => {
  const dataDir = setup(undefined);
  const fakePath = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { browser: { command: process.execPath, args: [fakePath] } } }));
  const hub = await open(dataDir);
  await go(hub, 'https://ok.com/');
  await hub.call('browser', 'browser_take_screenshot', {});
  expect(hub.gate('browser', 'browser_click', { target: 'e4' })?.block).toBeTruthy();
  expect((await hub.call('browser', 'browser_click', { target: 'e4' })).isError).toBe(true);
});

it('未知页面、未绑定的选择器不可操作，重定向到先问站不泄露正文', async () => {
  const r = await browserRig(rules([['ask.invalid', 'ask']])); hubs.push(r.hub);
  expect(r.hub.gate('browser', 'browser_snapshot', {})?.block).toBeTruthy();
  await go(r.hub, 'https://ok.com/');
  for (const target of ['f2e4', '#button']) expect(r.hub.gate('browser', 'browser_click', { target })?.block).toBeTruthy();
  const result = await go(r.hub, 'https://redirect.invalid/');
  expect(result.isError).toBe(true);
  expect(result.text).not.toContain('[ref=');
  expect(r.hub.gate('browser', 'browser_snapshot', {})?.enter).toContain('ask.invalid');
});

it('导航许可不能跨策略变更使用', async () => {
  const r = await browserRig(rules([])); hubs.push(r.hub);
  const args = { url: 'https://ok.com/' };
  r.hub.gate('browser', 'browser_navigate', args);
  r.setSites(rules([['ok.com', 'ask']]));
  expect((await r.hub.call('browser', 'browser_navigate', args)).isError).toBe(true);
  expect(r.calls()).toHaveLength(0);
});

it('从直接用改成先问，不能把旧访问当成批准', async () => {
  const b = await browserRig(rules([])); hubs.push(b.hub);
  await go(b.hub, 'https://ok.com/');
  b.setSites(rules([['ok.com', 'ask']]));
  expect(b.hub.gate('browser', 'browser_snapshot', {})?.enter).toContain('ok.com');
});

// 嵌在页面里的框架（f1e2）按框架自己的网站判。
const framed = async (sites: Parameters<typeof rules>[0], frameUrl?: string) => {
  const r = await browserRig(rules(sites)); hubs.push(r.hub);
  if (frameUrl !== undefined) writeFileSync(join(r.dataDir, 'frame-url'), frameUrl);
  await go(r.hub, 'https://ok.com/');
  const click = () => call(r.hub.tools(toolEnv()), 'mcp__browser__browser_click', { element: '下一步', target: 'f1e2' });
  const clicked = () => r.calls().filter((c) => c.tool === 'browser_click').length;
  return { ...r, click, clicked };
};

it('框架里的按钮：框架是直接用的网站，点得动，不出卡', async () => {
  const r = await framed([]);
  expect(await r.click()).not.toContain('调用失败');
  expect(r.clicked()).toBe(1);
  expect(r.asks).toEqual([]);
});

it('框架是不许去的网站：不点，话里说是哪个站', async () => {
  const r = await framed([['frame.com', 'block']]);
  expect(await r.click()).toContain('主人不许去 frame.com');
  expect(r.clicked()).toBe(0);
});

it('框架是先问我的网站：不点，话里说要主人在设置里改成直接用', async () => {
  const r = await framed([['frame.com', 'ask']]);
  const out = await r.click();
  expect(out).toContain('frame.com');
  expect(out).toContain('要主人在设置里改成直接用才能点');
  expect(r.clicked()).toBe(0);
});

it.each(['', 'error'])('认不出框架是哪个网站（%j）：不点', async (frameUrl) => {
  const r = await framed([], frameUrl);
  expect(await r.click()).toContain('认不出这个框架是哪个网站的');
  expect(r.clicked()).toBe(0);
});

it('页面自己写的框架（about:srcdoc）按外面那页算，点得动', async () => {
  const r = await framed([['frame.com', 'block']], 'about:srcdoc');
  await r.click();
  expect(r.clicked()).toBe(1);
});

it('框架里的按钮被拒后，外面那页还能接着点', async () => {
  const r = await framed([['frame.com', 'block']]);
  await r.click();
  await call(r.hub.tools(toolEnv()), 'mcp__browser__browser_click', { element: '搜索', target: 'e5' });
  expect(await call(r.hub.tools(toolEnv()), 'mcp__browser__browser_snapshot', {})).toContain('button "搜索"');
});
