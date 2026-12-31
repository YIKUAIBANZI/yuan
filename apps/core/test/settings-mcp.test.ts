import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { load } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import type { PermissionAsk } from '../src/agent/brain/types.ts';
import { permitVerb } from '../src/agent/brain/permits.ts';
import type { Builtin } from '../src/agent/mcp.ts';
import { CATALOG } from '../src/agent/mcp-catalog.ts';
import { logoOf } from '../src/settings/mcp-logos.ts';
import { startFakeBearerMcp } from './fakes/fake-bearer-mcp.ts';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';
import { bootMcp, HEADER, mcpData, toolEnv, type McpData } from './mcp-settings-rig.ts';
import { fakeCommand, commandLines } from './helpers.ts';
import { slashed } from '../src/platform/paths.ts';

const SLOW = fileURLToPath(new URL('./fakes/fake-slow-mcp.ts', import.meta.url));
const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const SECRET = 'tok-env-9f3k2';
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

function setup() {
  const d = mcpData();
  const calls = join(d.dataDir, 'calls.jsonl'); writeFileSync(calls, '');
  const notes = { type: 'stdio', command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: calls, NOTES_TOKEN: SECRET, NOTE_TITLE: '笔记' } };
  const paste = JSON.stringify({ mcpServers: { notes } });
  return { ...d, calls, notes, paste, called: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
}
const start = (d: McpData, o: Parameters<typeof bootMcp>[2] = {}) => bootMcp(cleanups, d, o);
const modes = (servers: { tools: { name: string; mode: string }[] }[]) => Object.fromEntries((servers[0]?.tools ?? []).map((t) => [t.name, t.mode]));

it('贴 mcpServers JSON：连上、列出工具、写进文件且留着开头注释；接口和日志里没有环境变量的值', async () => {
  const s = setup(); const c = await start(s);
  const added = await c.req('POST', '', { text: s.paste });
  expect(added.status).toBe(200);
  expect(added.body).toMatchObject({ added: ['notes'], failed: [] });
  expect(added.body.servers).toMatchObject([{ name: 'notes', label: 'notes', via: 'node', state: 'on' }]);
  expect(added.body.servers[0]?.tools.map((t) => t.name).sort()).toEqual(['create_note', 'search_notes', 'send_message']);
  expect(added.body.modes).toEqual([{ id: 'direct', label: '允许' }, { id: 'ask', label: '每次询问' }, { id: 'off', label: '禁止' }]);
  expect(added.body.hint).toBeTruthy();
  expect(c.events).toContain('settings.changed');
  expect(s.file().startsWith(HEADER)).toBe(true);
  expect(s.file()).toContain('笔记');
  expect(s.file()).not.toMatch(/\\u/);
  expect(load(s.file())).toMatchObject({ servers: { notes: { command: process.execPath, args: [NOTES] } } });
  expect(s.file()).not.toContain('type:');
  const listed = await c.req('GET', '');
  expect(listed.body.servers).toEqual(added.body.servers);
  for (const raw of [added.raw, listed.raw, JSON.stringify(c.logs)]) { expect(raw).not.toContain(SECRET); expect(raw).not.toContain(s.calls); expect(raw).not.toContain(NOTES); }
  expect(c.names()).toContain('mcp__notes__create_note');
});

it('主人起的中文名就是列表里显示的名字，重启后还在', async () => {
  const s = setup(); const first = await start(s);
  expect((await first.req('POST', '', { text: s.paste, name: '我的笔记' })).body.servers).toMatchObject([{ name: 'notes', label: '我的笔记' }]);
  await first.hub.close();
  expect((await (await start(s)).server('notes'))?.label).toBe('我的笔记');
});

it('一台都没加上：400 带原因，文件没变；几台全不成就一台一句；日志里没有环境变量的值', async () => {
  const s = setup(); const c = await start(s);
  const gone = { command: '/nonexistent/notes-mcp', env: { NOTES_TOKEN: SECRET } };
  expect(await c.req('POST', '', { text: JSON.stringify(gone) })).toMatchObject({ status: 400, body: { error: '找不到这个命令' } });
  expect(await c.req('POST', '', { text: JSON.stringify({ mcpServers: { a: gone, b: gone } }) })).toMatchObject({ status: 400, body: { error: 'a：找不到这个命令；b：找不到这个命令' } });
  expect(await c.req('POST', '', { text: '随便写的一句' })).toMatchObject({ status: 400, body: { error: '无法识别，请粘贴链接、命令或 JSON 配置' } });
  expect(s.file()).toBe(HEADER);
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect(JSON.stringify([c.raws, c.logs])).not.toContain(SECRET);
});

it('几台里有一台不成：其余照样加上，没成的那台和原因单独回', async () => {
  const s = setup(); const c = await start(s);
  const r = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { notes: s.notes, bad: { command: '/nonexistent/x' } } }) });
  expect(r.status).toBe(200);
  expect(r.body.added).toEqual(['notes']);
  expect(r.body.failed).toEqual([{ name: 'bad', why: '找不到这个命令' }]);
  expect(r.body.servers).toMatchObject([{ name: 'notes', state: 'on' }]);
  expect(s.file()).not.toContain('bad:');
});

it('贴一个要登录的链接：回登录页地址、那台等着登录；登录完就连上，令牌不进文件和接口', async () => {
  const oauth = await startFakeOauthMcp(); cleanups.push(() => oauth.close());
  const d = mcpData(); const c = await start(d);
  const r = await c.req('POST', '', { text: oauth.url('wiki'), name: 'wiki' });
  expect(r.status).toBe(200);
  expect(r.body.url).toContain('/authorize');
  expect(r.body).toMatchObject({ added: ['wiki'], servers: [{ name: 'wiki', state: 'auth', pending: true, tools: [] }] });
  expect((await c.grant(r.body.url as string)).raw).toContain('wiki 已连接');
  expect(await c.server('wiki')).toMatchObject({ state: 'on' });
  expect(c.names()).toContain('mcp__wiki__search');
  expect(oauth.issued.length).toBeGreaterThan(0);
  for (const token of oauth.issued) expect(JSON.stringify([d.file(), c.raws, c.logs])).not.toContain(token);
});

it('一次贴几台里有要登录的：不替主人开登录页，那台在列表里等他点', async () => {
  const oauth = await startFakeOauthMcp(); cleanups.push(() => oauth.close());
  const s = setup(); const c = await start(s);
  const r = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { notes: s.notes, wiki: { url: oauth.url('wiki') } } }) });
  expect(r.body.url).toBeUndefined();
  expect(r.body.added).toEqual(['notes', 'wiki']);
  expect(await c.server('wiki')).toMatchObject({ state: 'auth' });
  expect(await c.server('wiki')).not.toHaveProperty('pending');
});

it('对方要访问令牌又没有登录页：400 说缺令牌、什么都不存；带上令牌再贴就连上', async () => {
  const remote = await startFakeBearerMcp('tok-right-31'); cleanups.push(() => remote.close());
  const d = mcpData(); const c = await start(d);
  const bare = await c.req('POST', '', { text: remote.url, name: 'keyed' });
  expect(bare).toMatchObject({ status: 400, body: { token: true, error: '需要访问令牌' } });
  expect(d.file()).toBe(HEADER);
  expect(d.blob.items.size).toBe(0);
  const ok = await c.req('POST', '', { text: remote.url, name: 'keyed', token: 'tok-right-31' });
  expect(ok.body.servers).toMatchObject([{ name: 'keyed', state: 'on' }]);
  expect(load(d.file())).toMatchObject({ servers: { keyed: { headers: { Authorization: 'Bearer tok-right-31' } } } });
  expect(JSON.stringify([c.raws, c.logs])).not.toContain('tok-right-31');
});

it('断开：元和工人都看不到它，文件记 off；重启后仍断着；再连上就回来了；移除后没了', async () => {
  const s = setup(); const first = await start(s);
  await first.req('POST', '', { text: s.paste });
  const off = await first.req('POST', '/notes/disconnect');
  expect(off.body.servers).toMatchObject([{ name: 'notes', state: 'off', tools: [] }]);
  expect(first.names()).toEqual([]);
  expect(first.hub.catalog()).toEqual([]);
  expect(load(s.file())).toMatchObject({ servers: { notes: { off: true } } });
  await first.hub.close();

  const again = await start(s);
  expect(await again.server('notes')).toMatchObject({ state: 'off' });
  expect(again.hub.catalog()).toEqual([]);
  expect((await again.connect('notes')).body.servers).toMatchObject([{ name: 'notes', state: 'on' }]);
  expect(again.hub.catalog()).toHaveLength(3);
  expect(s.file()).not.toContain('off:');

  expect((await again.req('DELETE', '/notes')).body.servers).toEqual([]);
  expect(again.hub.catalog()).toEqual([]);
  expect(s.file()).not.toContain('notes:');
  expect((await again.connect('notes')).status).toBe(404);
});

it('连不上的服务：状态 failed 带原因；点连接还是连不上回 400', async () => {
  const c = await start(mcpData(`${HEADER}servers:\n  gone:\n    command: /nonexistent/gone-mcp\n`));
  expect((await c.req('GET', '')).body.servers).toMatchObject([{ name: 'gone', via: 'gone-mcp', state: 'failed', why: '找不到这个命令' }]);
  expect(await c.connect('gone')).toMatchObject({ status: 400, body: { error: '找不到这个命令' } });
});

/** 目录里一家起得慢的本机服务：answer() 之前一直在连。alive 数它现在有几个进程。 */
async function slow() {
  const d = mcpData();
  const gate = join(d.dataDir, 'answer');
  const c = await start(d, { catalog: [{ id: 'slow', name: '慢', blurb: '-', category: '甲', fields: [], spec: () => ({ command: process.execPath, args: [SLOW, gate], env: {} }) }] });
  const alive = () => commandLines().filter((line) => line.includes(gate)).length;
  const began = () => vi.waitFor(() => expect(alive()).toBe(1), { timeout: 5000 });
  const gone = () => vi.waitFor(() => expect(alive()).toBe(0), { timeout: 5000 });
  return { ...c, d, alive, began, gone, answer: () => writeFileSync(gate, ''), mute: () => rmSync(gate) };
}

it('正在连的时候写「连接中」，开始和结束都通知看板；再点一次并到同一次，不开第二个进程', async () => {
  const c = await slow();
  const before = c.changes();
  const first = c.connect('slow');
  await c.began();
  expect((await c.row('slow'))?.state).toBe('connecting');
  expect(c.changes()).toBe(before + 1);
  const second = c.connect('slow');
  c.answer();
  expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 200]);
  expect(c.alive()).toBe(1);
  expect(c.changes()).toBe(before + 2);
  expect((await c.server('slow'))?.state).toBe('on');
});

it('第一次连的途中取消：卡回到「连接」，进程不留，对方后来应答了也不会冒出来', async () => {
  const c = await slow();
  const file = c.d.file();
  const connecting = c.connect('slow');
  await c.began();
  const r = await c.req('DELETE', '/slow/connect');
  expect(r.body.catalog[0]?.state).toBe('available');
  c.answer();
  await connecting;
  await c.gone();
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect(c.d.file()).toBe(file);
});

it.each([['断开', 'POST', '/slow/disconnect', ['off']], ['移除', 'DELETE', '/slow', []]] as const)('重新打开的途中%s：当场生效，进程不留，事后不会自己回来', async (_, method, path, states) => {
  const c = await slow();
  c.answer();
  await c.connect('slow');
  await c.req('POST', '/slow/disconnect');
  await c.gone();
  c.mute();
  const connecting = c.connect('slow');
  await c.began();
  expect((await c.server('slow'))?.state).toBe('connecting');
  expect((await c.req(method, path)).body.servers.map((x) => x.state)).toEqual(states);
  await c.gone();
  c.answer();
  await connecting;
  expect((await c.req('GET', '')).body.servers.map((x) => x.state)).toEqual(states);
  expect(c.alive()).toBe(0);
});

it('没连成的原因挂在那一行：连上、取消、断开以后就没有了', async () => {
  const remote = await startFakeBearerMcp('good');
  cleanups.push(() => remote.close());
  const c = await start(mcpData(), { catalog: [{ id: 'keyed', name: '钥匙', blurb: '-', category: '甲', fields: [{ id: 'token', label: '令牌' }], spec: (v) => ({ url: remote.url, headers: { Authorization: `Bearer ${v.token}` } }) }] });
  const put = (token: string) => c.connect('keyed', { values: { token } });
  const why = '密钥无效，或没有权限';

  await put('bad');
  expect((await c.row('keyed'))?.why).toBe(why);
  await c.req('DELETE', '/keyed/connect');
  expect(await c.row('keyed')).not.toHaveProperty('why');
  await put('bad');
  await put('good');
  expect(await c.row('keyed')).not.toHaveProperty('why');
  // 已经连着的换一把错的：原因记在它自己那一行，旧的照用。
  await put('bad');
  expect(await c.server('keyed')).toMatchObject({ state: 'on', why });
  await c.req('POST', '/keyed/disconnect');
  expect(await c.server('keyed')).not.toHaveProperty('why');
});

it('工具列表：往外发的锁在每次询问，只看不改的标出来', async () => {
  const s = setup(); const c = await start(s);
  const added = await c.req('POST', '', { text: s.paste });
  const chips = Object.fromEntries((added.body.servers[0]?.tools ?? []).map((t) => [t.name, t]));
  expect(chips.send_message).toMatchObject({ mode: 'ask', locked: true });
  expect(chips.create_note).toEqual({ name: 'create_note', title: 'create_note', description: '建笔记', mode: 'direct' });
  expect(chips.search_notes).toMatchObject({ mode: 'direct', readOnly: true });
});

it('禁止的工具：元和工人都看不到也调不了，设置里还列着；改回允许就回来', async () => {
  const s = setup(); const c = await start(s);
  await c.req('POST', '', { text: s.paste });
  const off = await c.req('PUT', '/notes/tools', { tools: ['create_note'], mode: 'off' });
  expect(off.status).toBe(200);
  expect(modes(off.body.servers)).toEqual({ search_notes: 'direct', create_note: 'off', send_message: 'ask' });
  expect(c.names()).not.toContain('mcp__notes__create_note');
  expect(c.hub.catalog().map((t) => t.name).sort()).toEqual(['search_notes', 'send_message']);
  expect((await c.hub.call('notes', 'create_note', { title: 'x' })).isError).toBe(true);
  expect(s.called()).toEqual([]);

  await c.req('PUT', '/notes/tools', { tools: ['create_note'], mode: 'direct' });
  expect(c.names()).toContain('mcp__notes__create_note');
  expect(s.file()).not.toContain('block');
});

it('往外发的选「允许」仍是每次询问、不写进文件；选「禁止」照样能禁', async () => {
  const s = setup(); const c = await start(s);
  await c.req('POST', '', { text: s.paste });
  const direct = await c.req('PUT', '/notes/tools', { tools: ['send_message'], mode: 'direct' });
  expect(direct.status).toBe(200);
  expect(modes(direct.body.servers).send_message).toBe('ask');
  expect(c.hub.catalog().find((t) => t.name === 'send_message')?.gate).toBe('external_send');
  expect(s.file()).not.toContain('send_message');

  const off = await c.req('PUT', '/notes/tools', { tools: ['send_message'], mode: 'off' });
  expect(modes(off.body.servers).send_message).toBe('off');
  expect(c.names()).not.toContain('mcp__notes__send_message');
});

it('本来就锁着的改成「每次询问」不写进文件：主人在聊天里亲口说了要发，还是算数', async () => {
  const s = setup(); const asks: PermissionAsk[] = [];
  const c = await start(s, { approve: async (ask) => { asks.push(ask); return { allow: false, reason: '没点头。' }; } });
  await c.req('POST', '', { text: s.paste });
  await c.req('PUT', '/notes/tools', { tools: ['send_message'], mode: 'ask' });
  expect(s.file()).not.toContain('send_message');
  const env = { ...toolEnv, ownerAsked: (said: string) => said === '发给小王' };
  const send = c.hub.tools(env).find((t) => t.name === 'mcp__notes__send_message');
  await send?.execute('1', { to: '小王', text: '晚上见', asked: '发给小王' } as never);
  expect(asks).toEqual([]);
  expect(s.called()).toHaveLength(1);
});

it('一次改几个，存进 mcp.yaml，重启后还在；「每次询问」工人手里已经拿到的那一项也跟着变', async () => {
  const s = setup(); const first = await start(s);
  await first.req('POST', '', { text: s.paste });
  const held = first.hub.catalog().find((t) => t.name === 'create_note');
  await first.req('PUT', '/notes/tools', { tools: ['create_note', 'search_notes'], mode: 'ask' });
  expect(held?.gate).not.toBeNull();
  await first.req('PUT', '/notes/tools', { tools: ['search_notes'], mode: 'off' });
  expect(load(s.file())).toMatchObject({ servers: { notes: { ask: ['search_notes', 'create_note'], block: ['search_notes'] } } });
  await first.hub.close();

  const again = await start(s);
  expect(modes((await again.req('GET', '')).body.servers)).toEqual({ search_notes: 'off', create_note: 'ask', send_message: 'ask' });
  expect(again.hub.catalog().find((t) => t.name === 'create_note')?.gate).not.toBeNull();
});

it('名单里有一个不认得的工具：404，一个都不改', async () => {
  const s = setup(); const c = await start(s);
  await c.req('POST', '', { text: s.paste });
  const before = s.file();
  expect((await c.req('PUT', '/notes/tools', { tools: ['create_note', 'nope'], mode: 'off' })).status).toBe(404);
  expect((await c.req('PUT', '/nobody/tools', { tools: ['create_note'], mode: 'off' })).status).toBe(404);
  expect(s.file()).toBe(before);
  expect(c.names()).toContain('mcp__notes__create_note');
});

it('元调「每次询问」的工具：先出卡，没批不执行，批了才执行；允许的不出卡', async () => {
  const s = setup(); const asks: PermissionAsk[] = []; let allow = false;
  const c = await start(s, { approve: async (ask) => { asks.push(ask); return { allow, reason: allow ? '批了' : '主人拒绝了。' }; } });
  await c.req('POST', '', { text: s.paste });

  expect(await c.run('mcp__notes__send_message', { to: '小王', text: '晚上见' })).toContain('没有执行 notes.send_message');
  expect(s.called()).toEqual([]);
  expect(asks).toMatchObject([{ brain: '元', channel: 'web', turnId: 'turn-1', tool: 'mcp__notes__send_message', detail: '{"to":"小王","text":"晚上见"}' }]);
  expect(permitVerb(asks[0]?.tool ?? '')).toBe('用 notes.send_message');

  allow = true;
  expect(await c.run('mcp__notes__send_message', { to: '小王', text: '晚上见' })).toContain('send_message');
  expect(s.called()).toHaveLength(1);
  await c.run('mcp__notes__create_note', { title: '周报' });
  expect(asks).toHaveLength(2);

  // 主人点名的也要先问；参数长也整段给他看。
  await c.req('PUT', '/notes/tools', { tools: ['create_note'], mode: 'ask' });
  allow = false;
  await c.run('mcp__notes__create_note', { title: '长'.repeat(500) });
  expect(asks).toHaveLength(3);
  expect(asks[2]?.detail).toContain('长'.repeat(500));
  expect(s.called()).toHaveLength(2);
});

it('贴 docker run -e KEY=值：密钥不会成了服务名，接口返回和日志里也没有', async () => {
  const s = setup();
  const bin = join(s.dataDir, 'bin'); mkdirSync(bin);
  fakeCommand(bin, 'docker', `FAKE_NOTES_LOG='${slashed(s.calls)}' exec '${slashed(process.execPath)}' '${slashed(NOTES)}'`);
  const c = await start(s, { env: { PATH: [bin, process.env.PATH].join(delimiter), HOME: s.dataDir } });
  const added = await c.req('POST', '', { text: `docker run -i --rm -e NOTES_TOKEN=${SECRET} mcp/notes` });
  expect(added.body.added).toEqual(['notes']);
  expect(added.body.servers).toMatchObject([{ name: 'notes', state: 'on' }]);
  await c.req('GET', '');
  expect(JSON.stringify([c.raws, c.logs])).not.toContain(SECRET);
});

it('远程写法：带请求头的 JSON 或裸链接真连上本机的服务；请求头不回给看板', async () => {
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
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => new Promise((r) => srv.close(r))); });

  const s = setup(); const c = await start(s);
  const url = `http://127.0.0.1:${port}/mcp`;
  const added = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { weather: { type: 'http', url, headers: { Authorization: 'Bearer tok-remote-77' } } } }) });
  expect(added.body.servers).toMatchObject([{ name: 'weather', via: `127.0.0.1:${port}`, state: 'on', tools: [{ name: 'get_weather', mode: 'direct' }] }]);
  expect(seen).toContain('Bearer tok-remote-77');
  expect(added.raw).not.toContain('tok-remote-77');
  expect(load(s.file())).toMatchObject({ servers: { weather: { url, headers: { Authorization: 'Bearer tok-remote-77' } } } });
  expect(await c.run('mcp__weather__get_weather', {})).toContain('晴');

  const bare = await c.req('POST', '', { text: `http://localhost:${port}/mcp` });
  expect(bare.body.servers.map((x) => x.name)).toEqual(['weather', 'localhost']);
});

const builtin: Builtin = { name: 'browser', label: '浏览器', command: process.execPath, args: [NOTES] };

it('列表里没有自带的（它有自己的设置页），它也不能移除', async () => {
  const s = setup(); const c = await start(s, { builtins: [builtin] });
  await c.req('POST', '', { text: s.paste });
  expect((await c.req('GET', '')).body.servers.map((x) => x.name)).toEqual(['notes']);
  expect(await c.req('DELETE', '/browser')).toMatchObject({ status: 400, body: { error: '内置连接器只能关闭，不能移除' } });
  expect(c.hub.servers().find((x) => x.name === 'browser')).toMatchObject({ state: 'on' });
});

it('已有自带的 browser 时再贴一个叫 browser 的：新的存成 browser2，自带的不被盖掉', async () => {
  const s = setup(); const c = await start(s, { builtins: [builtin] });
  const added = await c.req('POST', '', { text: JSON.stringify({ mcpServers: { browser: s.notes } }) });
  expect(added.body.added).toEqual(['browser2']);
  expect(c.hub.servers().map((x) => x.name)).toEqual(['browser', 'browser2']);
  expect(load(s.file())).toMatchObject({ servers: { browser2: { command: process.execPath } } });
});

it('图标：给得出、类型对；不认识的名字和带 ../ 的 404', async () => {
  const c = await start(mcpData());
  for (const [file, type] of [['github.svg', 'image/svg+xml'], ['feishu.webp', 'image/webp']] as const) {
    const r = await c.app.request(`/api/settings/mcp/logo/${file}`);
    expect([r.status, r.headers.get('content-type')], file).toEqual([200, type]);
    expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(0);
  }
  for (const file of ['nope.svg', 'github.png', '..%2Fmcp-catalog.ts', '..%2Flogos%2Fgithub.svg']) expect((await c.app.request(`/api/settings/mcp/logo/${file}`)).status, file).toBe(404);
});

it('目录里每一家都有图标文件，列表里带着它的地址', async () => {
  const ids = CATALOG.map((e) => ('url' in e && e.client?.group?.id) || e.id);
  expect(ids.filter((id) => !logoOf(id))).toEqual([]);
  expect(CATALOG.map((e) => e.id).filter((id) => !logoOf(id))).toEqual([]);
  expect(existsSync(new URL('../src/agent/logos/brave.svg', import.meta.url))).toBe(true);
  const c = await start(mcpData());
  expect((await c.req('GET', '')).body.catalog.filter((x) => !x.logo)).toEqual([]);
});
