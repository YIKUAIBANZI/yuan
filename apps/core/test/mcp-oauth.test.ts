import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { McpAuthorizeResponse, McpResponse } from '@yuan/shared';
import { startMcp, type McpHub } from '../src/agent/mcp.ts';
import { CATALOG as ALL, type OAuthEntry } from '../src/agent/mcp-catalog.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { mountMcp, parsePaste } from '../src/settings/mcp.ts';
import type { BlobStore } from '../src/secrets.ts';
import { memoryFixture } from './memory-fixture.ts';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';

// 这份只测直接网页授权那种，不含要先填客户端的。
const CATALOG = ALL.filter((e): e is OAuthEntry => 'url' in e && !e.client);

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const env = { config: { agent: { name: '元' } }, turn: { turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;
type Reply = McpResponse & Partial<McpAuthorizeResponse> & { error?: string };

function memoryBlob() {
  const items = new Map<string, string>();
  const store: BlobStore = { get: async (a) => items.get(a), set: async (a, t) => { items.set(a, t); }, delete: async (a) => { items.delete(a); } };
  return { items, store };
}

async function setup() {
  const fake = await startFakeOauthMcp();
  cleanups.push(() => fake.close());
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-oauth-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), '# 外部工具\n');
  return { fake, dataDir, blob: memoryBlob(), file: () => readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8') };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function boot(s: Setup, secrets = s.blob.store) {
  const logs: object[] = []; const events: string[] = []; let changes = 0;
  const hub: McpHub = await startMcp({
    callbackUrl: () => 'http://localhost:1/oauth/callback', dataDir: s.dataDir, env: { PATH: process.env.PATH, HOME: s.dataDir },
    log: (e) => logs.push(e), approve: async () => ({ allow: false, reason: '' }), secrets,
    catalog: CATALOG.map((e) => ({ ...e, url: s.fake.url(e.id) })), changed: () => { changes++; },
  });
  cleanups.push(() => hub.close());
  const app = new Hono();
  mountMcp(app, { mcp: hub, emit: (e) => events.push(e.type) });
  const raws: string[] = [];
  const req = async (method: string, path: string, body?: object) => {
    const r = await app.request(path.startsWith('/oauth') ? path : `/api/settings/mcp${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    const raw = await r.text(); raws.push(raw);
    return { status: r.status, raw, body: (raw.startsWith('{') ? JSON.parse(raw) : {}) as Reply };
  };
  // 主人在授权页点同意：跟着授权服务器的 302 回到回调地址。
  const grant = async (url: string) => {
    const hop = await fetch(url, { redirect: 'manual' });
    const to = new URL(hop.headers.get('location') as string);
    return req('GET', to.pathname + to.search);
  };
  const connect = async (id: string) => {
    const r = await req('POST', `/${id}/authorize`);
    expect(r.status).toBe(200);
    return r;
  };
  const entry = async (id: string) => (await req('GET', '')).body.catalog.find((c) => c.id === id);
  const server = async (id: string) => (await req('GET', '')).body.servers.find((x) => x.name === id);
  const run = async (name: string, args: object) => {
    const tool = hub.tools(env).find((t) => t.name === name);
    if (!tool) throw new Error(`没有工具 ${name}`);
    return ((await tool.execute('1', args as never)) as { content: { text: string }[] }).content[0]?.text ?? '';
  };
  return { hub, app, logs, events, raws, req, grant, connect, entry, server, run, changes: () => changes };
}
type Boot = Awaited<ReturnType<typeof boot>>;

async function connected(s: Setup, c: Boot, id = 'notion') {
  const { body } = await c.connect(id);
  expect(body.url).toBeTruthy();
  const page = await c.grant(body.url as string);
  expect(page.raw).toContain(`${CATALOG.find((e) => e.id === id)?.name} 已连接`);
}

it('目录：13 家，都是「可用」，不带地址', async () => {
  const s = await setup(); const c = await boot(s);
  const { body, raw } = await c.req('GET', '');
  expect(body.catalog).toHaveLength(13);
  expect(body.catalog.map((e) => e.id)).toEqual(CATALOG.map((e) => e.id));
  expect(body.catalog.every((e) => e.state === 'available')).toBe(true);
  expect(body.servers).toEqual([]);
  expect(raw).not.toContain('"url"');
  expect(raw).not.toContain(s.fake.url('notion'));
});

it('点连接：给授权页地址、行变「等你授权」；同意后回调页说「已连接」，工具能用，文件和日志里没有令牌', async () => {
  const s = await setup(); const c = await boot(s);
  const { body } = await c.connect('notion');
  expect(body.url).toContain('/authorize');
  expect(body.catalog.find((e) => e.id === 'notion')?.state).toBe('pending');
  expect(body.servers).toEqual([]);

  const page = await c.grant(body.url as string);
  expect(page.status).toBe(200);
  expect(page.raw).toContain('Notion 已连接');
  expect((await c.entry('notion'))?.state).toBe('connected');
  const srv = await c.server('notion');
  expect(srv).toMatchObject({ name: 'notion', label: 'Notion', state: 'on' });
  expect(srv?.tools.map((t) => t.name).sort()).toEqual(['create_page', 'search']);
  expect(c.events).toContain('settings.changed');
  expect(await c.run('mcp__notion__search', { query: '周报' })).toContain('找到 3 条：周报');

  expect(s.file()).toContain('oauth: true');
  expect(s.file()).not.toMatch(/token|client_id|client-1|Bearer/i);
  for (const secret of s.fake.issued) {
    expect(s.file()).not.toContain(secret);
    expect(JSON.stringify(c.logs)).not.toContain(secret);
    for (const raw of c.raws) expect(raw).not.toContain(secret);
  }
  expect(s.fake.issued.length).toBeGreaterThan(0);
  expect(s.blob.items.has('mcp-notion')).toBe(true);
});

it('移除：钥匙串里那条没了，目录里回到「可用」', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(s, c);
  expect((await c.req('DELETE', '/notion')).status).toBe(200);
  expect(s.blob.items.has('mcp-notion')).toBe(false);
  expect((await c.entry('notion'))?.state).toBe('available');
  expect(await c.server('notion')).toBeUndefined();
});

it('access token 过期：工具照样能用，悄悄续期，状态还是「on」', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(s, c);
  s.fake.expireAccess();
  expect(await c.run('mcp__notion__search', { query: 'a' })).toContain('找到 3 条：a');
  expect(s.fake.refreshes).toBe(1);
  expect((await c.server('notion'))?.state).toBe('on');
});

it('授权被收回：调用时说要重新连接，状态变 auth 并通知看板；重新授权后回到 on', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(s, c);
  const before = c.changes();
  s.fake.revoke();
  expect(await c.run('mcp__notion__search', { query: 'a' })).toContain('这台连接器要重新连接');
  expect((await c.server('notion'))?.state).toBe('auth');
  expect((await c.entry('notion'))?.state).toBe('auth');
  expect(c.changes()).toBe(before + 1);

  const again = await c.connect('notion');
  expect(again.body.url).toBeTruthy();
  expect((await c.grant(again.body.url as string)).raw).toContain('Notion 已连接');
  expect((await c.server('notion'))?.state).toBe('on');
  expect(await c.run('mcp__notion__search', { query: 'b' })).toContain('找到 3 条：b');
});

it('重启：钥匙串还在就直接是 on，不再授权；钥匙串空了是 auth，也不去敲服务', async () => {
  const s = await setup(); const first = await boot(s);
  await connected(s, first);
  await first.hub.close();

  const second = await boot(s);
  expect((await second.server('notion'))?.state).toBe('on');
  expect(await second.run('mcp__notion__search', { query: 'x' })).toContain('找到 3 条：x');
  await second.hub.close();

  const emptied = memoryBlob();
  const requests = s.fake.requests;
  const third = await boot(s, emptied.store);
  expect((await third.server('notion'))?.state).toBe('auth');
  expect(s.fake.requests).toBe(requests);
});

it('主人点了拒绝：回调页「没连上」，行回到可用并写明「没有授权」；再点连接，原因清掉', async () => {
  const s = await setup(); const c = await boot(s);
  s.fake.mode = 'deny';
  const { body } = await c.connect('linear');
  const page = await c.grant(body.url as string);
  expect(page.raw).toContain('连接失败');
  expect(page.raw).toContain('没有授权');
  expect(await c.entry('linear')).toMatchObject({ state: 'available', why: '没有授权' });
  expect(await c.server('linear')).toBeUndefined();

  const retry = await c.connect('linear');
  const row = retry.body.catalog.find((e) => e.id === 'linear');
  expect(row?.why).toBeUndefined();
  expect(row?.state).toBe('pending');
});

it('回调里的 state 不认识：「没连上」，什么都不变；error 里的标签被转义', async () => {
  const s = await setup(); const c = await boot(s);
  const before = (await c.req('GET', '')).raw;
  const unknown = await c.req('GET', '/oauth/callback?state=nope&code=abc');
  expect(unknown.raw).toContain('连接失败');
  expect(unknown.raw).toContain('过期');
  expect((await c.req('GET', '')).raw).toBe(before);

  const { body } = await c.connect('sentry');
  const state = new URL(body.url as string).searchParams.get('state') as string;
  const evil = await c.req('GET', `/oauth/callback?state=${state}&error=${encodeURIComponent('<script>alert(1)</script>')}`);
  expect(evil.raw).toContain('连接失败');
  expect(evil.raw).toContain('&lt;script&gt;alert(1)');
  expect(evil.raw).not.toContain('<script>alert(1)');
});

it('对不存在的服务点授权：404', async () => {
  const s = await setup(); const c = await boot(s);
  expect((await c.req('POST', '/nope/authorize')).status).toBe(404);
});

it('贴 JSON 里写 oauth: true：存下来的规格没有 oauth', () => {
  const parsed = parsePaste(JSON.stringify({ mcpServers: { remote: { url: 'https://example.com/mcp', oauth: true } } }), new Set());
  expect(parsed).toEqual([['remote', { url: 'https://example.com/mcp', headers: {} }]]);
});

it('回调只收 localhost 的 GET：别的路径、别的方法都是 403', async () => {
  const f = memoryFixture();
  const port = 8765;
  const host = { Host: `localhost:${port}` };
  const url = (p: string) => `http://localhost:${port}${p}`;
  const callback = await f.send(url('/oauth/callback?state=x&code=y'), { headers: host });
  expect(callback.status).not.toBe(403);
  expect((await f.send(url('/api/meta'), { headers: host })).status).toBe(403);
  expect((await f.send(url('/'), { headers: host })).status).toBe(403);
  expect((await f.send(url('/oauth/callback'), { method: 'POST', headers: { ...host, 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
});
