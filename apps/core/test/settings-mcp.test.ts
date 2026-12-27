import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import type { McpResponse } from '@yuan/shared';
import type { Approver, PermissionAsk } from '../src/agent/brain/types.ts';
import { permitVerb } from '../src/agent/brain/permits.ts';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { mountMcp, parsePaste } from '../src/settings/mcp.ts';

const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const HEADER = '# 外部工具\n# 主人手写的说明\n';
const SECRET = 'tok-env-9f3k2';
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const env = { config: { agent: { name: '元' } }, turn: { turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-smcp-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), HEADER);
  const calls = join(dataDir, 'calls.jsonl'); writeFileSync(calls, '');
  const paste = JSON.stringify({ mcpServers: { notes: { type: 'stdio', command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: calls, NOTES_TOKEN: SECRET, NOTE_TITLE: '笔记' } } } });
  return { dataDir, calls, paste, file: () => readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8'), called: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}

async function start(dataDir: string, approve: Approver = async () => ({ allow: false, reason: '' }), builtins?: Builtin[]) {
  const logs: object[] = [];
  const hub: McpHub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: (e) => logs.push(e), approve, ...(builtins && { builtins }) });
  cleanups.push(() => hub.close());
  const app = new Hono(); const events: string[] = [];
  mountMcp(app, { mcp: hub, emit: (e) => events.push(e.type) });
  const req = async (method: string, path: string, body?: object) => {
    const r = await app.request(`/api/settings/mcp${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    const raw = await r.text();
    return { status: r.status, raw, body: JSON.parse(raw) as McpResponse & { error?: string } };
  };
  return { hub, logs, events, req };
}

const names = (hub: McpHub) => hub.tools(env).map((t) => t.name);
const run = async (hub: McpHub, name: string, args: object) => {
  const tool = hub.tools(env).find((t) => t.name === name);
  if (!tool) throw new Error(`没有工具 ${name}`);
  const r = await tool.execute('1', args as never) as { content: { text: string }[] };
  return r.content[0]?.text ?? '';
};

it('贴 mcpServers JSON：连上、列出工具、写进文件且留着开头注释；接口和日志里没有环境变量的值', async () => {
  const s = setup(); const c = await start(s.dataDir);
  const added = await c.req('POST', '', { text: s.paste });
  expect(added.status).toBe(200);
  expect(added.body.servers).toMatchObject([{ name: 'notes', via: 'node', state: 'on' }]);
  expect(added.body.servers[0]?.tools.map((t) => t.name).sort()).toEqual(['create_note', 'search_notes', 'send_message']);
  expect(added.body.modes).toEqual([{ id: 'direct', label: '允许' }, { id: 'ask', label: '每次询问' }]);
  expect(added.body.hint).toBeTruthy();
  expect(c.events).toContain('settings.changed');
  expect(s.file().startsWith(HEADER)).toBe(true);
  expect(s.file()).toContain('笔记');
  expect(s.file()).not.toMatch(/\\u/);
  expect(load(s.file())).toMatchObject({ servers: { notes: { command: process.execPath, args: [NOTES] } } });
  expect(s.file()).not.toContain('type:');
  const listed = await c.req('GET', '');
  expect(listed.body).toEqual(added.body);
  for (const raw of [added.raw, listed.raw, JSON.stringify(c.logs)]) { expect(raw).not.toContain(SECRET); expect(raw).not.toContain(s.calls); expect(raw).not.toContain(NOTES); }
  expect(names(c.hub)).toContain('mcp__notes__create_note');
});

it('贴连不上的、认不出的：400 带一句原因，文件没变；日志里也没有环境变量的值', async () => {
  const s = setup(); const c = await start(s.dataDir);
  const bad = await c.req('POST', '', { text: JSON.stringify({ command: '/nonexistent/notes-mcp', env: { NOTES_TOKEN: SECRET } }) });
  expect(bad.status).toBe(400);
  expect(bad.body.error).toBe('notes 连接失败：找不到这个命令');
  expect((await c.req('POST', '', { text: '随便写的一句' })).status).toBe(400);
  expect((await c.req('POST', '', { text: JSON.stringify({ mcpServers: { 'a b': { command: 'x' } } }) })).body.error).toContain('只能用字母');
  expect(s.file()).toBe(HEADER);
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect(JSON.stringify(c.logs)).not.toContain(SECRET);
});

it('断开：元和工人都看不到它，文件记 off；重启后仍断着；再连上就回来了', async () => {
  const s = setup(); const first = await start(s.dataDir);
  await first.req('POST', '', { text: s.paste });
  const off = await first.req('POST', '/notes/disconnect');
  expect(off.body.servers).toMatchObject([{ name: 'notes', state: 'off', tools: [] }]);
  expect(names(first.hub).filter((n) => n.startsWith('mcp__notes__'))).toEqual([]);
  expect(first.hub.catalog()).toEqual([]);
  expect(load(s.file())).toMatchObject({ servers: { notes: { off: true } } });
  await first.hub.close();

  const again = await start(s.dataDir);
  expect((await again.req('GET', '')).body.servers).toMatchObject([{ name: 'notes', state: 'off' }]);
  expect(again.hub.catalog()).toEqual([]);
  const on = await again.req('POST', '/notes/connect');
  expect(on.body.servers).toMatchObject([{ name: 'notes', state: 'on' }]);
  expect(again.hub.catalog()).toHaveLength(3);
  expect(names(again.hub)).toContain('mcp__notes__search_notes');
  expect(s.file()).not.toContain('off');

  const gone = await again.req('DELETE', '/notes');
  expect(gone.body.servers).toEqual([]);
  expect(again.hub.catalog()).toEqual([]);
  expect(s.file()).not.toContain('notes:');
  expect((await again.req('POST', '/notes/connect')).status).toBe(404);
});

it('连不上的服务：状态 failed 带原因；点连接还是连不上回 400', async () => {
  const s = setup();
  writeFileSync(join(s.dataDir, 'config/mcp.yaml'), `${HEADER}servers:\n  gone:\n    command: /nonexistent/gone-mcp\n`);
  const c = await start(s.dataDir);
  expect((await c.req('GET', '')).body.servers).toMatchObject([{ name: 'gone', via: 'gone-mcp', state: 'failed', why: '找不到这个命令' }]);
  const retry = await c.req('POST', '/gone/connect');
  expect(retry.status).toBe(400);
  expect(retry.body.error).toBe('找不到这个命令');
});

it('拖工具：中性的拖到「先问我」写进 ask，工人目录里立刻要批；拖回去就没了；往外发的锁着改不动', async () => {
  const s = setup(); const c = await start(s.dataDir);
  const added = await c.req('POST', '', { text: s.paste });
  const chips = Object.fromEntries((added.body.servers[0]?.tools ?? []).map((t) => [t.name, t]));
  expect(chips.send_message).toMatchObject({ mode: 'ask', locked: true });
  expect(chips.create_note).toEqual({ name: 'create_note', description: '建笔记', mode: 'direct' });
  expect(chips.search_notes?.mode).toBe('direct');
  const held = c.hub.catalog().find((t) => t.name === 'create_note');

  const asked = await c.req('PUT', '/notes/tools/create_note', { mode: 'ask' });
  expect(asked.body.servers[0]?.tools.find((t) => t.name === 'create_note')).toEqual({ name: 'create_note', description: '建笔记', mode: 'ask' });
  expect(load(s.file())).toMatchObject({ servers: { notes: { ask: ['create_note'] } } });
  expect(c.hub.catalog().find((t) => t.name === 'create_note')?.gate).not.toBeNull();
  // 工人这一轮早先拿到的那一项也跟着变。
  expect(held?.gate).not.toBeNull();

  await c.req('PUT', '/notes/tools/create_note', { mode: 'direct' });
  expect(s.file()).not.toContain('ask');
  expect(c.hub.catalog().find((t) => t.name === 'create_note')?.gate).toBeNull();

  const locked = await c.req('PUT', '/notes/tools/send_message', { mode: 'direct' });
  expect(locked.status).toBe(400);
  expect(locked.body.error).toBe('对外发送和付款的工具必须每次询问');
  expect(c.hub.catalog().find((t) => t.name === 'send_message')?.gate).toBe('external_send');
  expect((await c.req('PUT', '/notes/tools/nope', { mode: 'ask' })).status).toBe(404);
});

it('元调「先问我」的工具：先出卡，没批不执行，批了才执行；直接用的不出卡', async () => {
  const s = setup(); const asks: PermissionAsk[] = []; let allow = false;
  const c = await start(s.dataDir, async (ask) => { asks.push(ask); return { allow, reason: allow ? '批了' : '主人拒绝了。' }; });
  await c.req('POST', '', { text: s.paste });

  const denied = await run(c.hub, 'mcp__notes__send_message', { to: '小王', text: '晚上见' });
  expect(denied).toContain('没有执行 notes.send_message');
  expect(s.called()).toEqual([]);
  expect(asks).toMatchObject([{ brain: '元', channel: 'web', turnId: 'turn-1', tool: 'mcp__notes__send_message', detail: '{"to":"小王","text":"晚上见"}' }]);
  expect(permitVerb(asks[0]?.tool ?? '')).toBe('用 notes.send_message');

  allow = true;
  expect(await run(c.hub, 'mcp__notes__send_message', { to: '小王', text: '晚上见' })).toContain('send_message');
  expect(s.called()).toHaveLength(1);

  await run(c.hub, 'mcp__notes__create_note', { title: '周报' });
  expect(asks).toHaveLength(2);
  expect(s.called()).toHaveLength(2);

  // 主人点名的也要先问；参数太长截断。
  await c.req('PUT', '/notes/tools/create_note', { mode: 'ask' });
  allow = false;
  await run(c.hub, 'mcp__notes__create_note', { title: '长'.repeat(500) });
  expect(asks).toHaveLength(3);
  expect(asks[2]?.detail).toContain('长'.repeat(500));
  expect(s.called()).toHaveLength(2);
});

it('远程写法：链接或带请求头的 JSON 真连上本机的 Streamable HTTP 服务；请求头不回给看板', async () => {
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

  const s = setup(); const c = await start(s.dataDir);
  const url = `http://127.0.0.1:${port}/mcp`;
  const added = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { weather: { type: 'http', url, headers: { Authorization: 'Bearer tok-remote-77' } } } }) });
  expect(added.body.servers).toMatchObject([{ name: 'weather', via: `127.0.0.1:${port}`, state: 'on', tools: [{ name: 'get_weather', mode: 'direct' }] }]);
  expect(seen).toContain('Bearer tok-remote-77');
  expect(added.raw).not.toContain('tok-remote-77');
  expect(load(s.file())).toMatchObject({ servers: { weather: { url, headers: { Authorization: 'Bearer tok-remote-77' } } } });
  expect(await run(c.hub, 'mcp__weather__get_weather', {})).toContain('晴');

  const bare = await c.req('POST', '', { text: `http://localhost:${port}/mcp` });
  expect(bare.body.servers.map((x) => x.name)).toEqual(['weather', 'localhost']);
});

it('起名：取链接主机里有辨识度的那段、启动器跑的那个包；重名加数字', () => {
  const named = (text: string, taken: string[] = []) => { const r = parsePaste(text, new Set(taken)); return typeof r === 'string' ? r : r.map(([n]) => n); };
  expect(named('https://mcp.notion.com/mcp')).toEqual(['notion']);
  expect(named('https://docs.mcp.cloudflare.com/sse')).toEqual(['cloudflare']);
  expect(named('https://mcp.notion.com/mcp', ['notion'])).toEqual(['notion2']);
  expect(named(JSON.stringify({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] }))).toEqual(['filesystem']);
  expect(named(JSON.stringify({ command: 'npx', args: ['-y', '@upstash/context7-mcp@latest'] }))).toEqual(['context7']);
  expect(named(JSON.stringify({ command: 'uvx', args: ['mcp-server-fetch'] }))).toEqual(['fetch']);
  expect(named(JSON.stringify({ a: { command: 'x' }, b: { url: 'https://x.dev/mcp', transport: 'sse' } }))).toEqual(['a', 'b']);
});

const builtin: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [NOTES] };
const ask = async () => ({ allow: false, reason: '' });

it('连接器列表里没有自带的（它有自己的设置页）；贴进来的照常在', async () => {
  const s = setup(); const c = await start(s.dataDir, ask, [builtin]);
  await c.req('POST', '', { text: s.paste });
  const { servers } = (await c.req('GET', '')).body;
  expect(servers.map((x) => x.name)).toEqual(['notes']);
  expect(c.hub.servers().find((x) => x.name === 'browser')).toMatchObject({ state: 'on' });
});

it('移除自带的：400「内置连接器只能关闭，不能移除」，它还在', async () => {
  const s = setup(); const c = await start(s.dataDir, ask, [builtin]);
  const r = await c.req('DELETE', '/browser');
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('内置连接器只能关闭，不能移除');
  expect(c.hub.servers().map((x) => x.name)).toEqual(['browser']);
});

it('已有自带的 browser 时再贴一个叫 browser 的：新的存成 browser2，自带的不被盖掉', async () => {
  const s = setup(); const c = await start(s.dataDir, ask, [builtin]);
  const added = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { browser: { command: process.execPath, args: [NOTES] } } }) });
  expect(added.status).toBe(200);
  expect(added.body.servers.map((x) => x.name)).toEqual(['browser2']);
  expect(c.hub.servers().map((x) => x.name)).toEqual(['browser', 'browser2']);
  expect(load(s.file())).toMatchObject({ servers: { browser: { builtin: true }, browser2: { command: process.execPath } } });
});
