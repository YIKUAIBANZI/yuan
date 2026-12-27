import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import type { McpAuthorizeResponse, McpResponse } from '@yuan/shared';
import { startMcp, type McpHub } from '../src/agent/mcp.ts';
import { CATALOG, type CatalogClient, type CatalogEntry, type FilledEntry, type OAuthEntry } from '../src/agent/mcp-catalog.ts';
import { mountMcp } from '../src/settings/mcp.ts';
import type { BlobStore } from '../src/secrets.ts';
import { startFakeBearerMcp } from './fakes/fake-bearer-mcp.ts';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';

const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const KEY = 'pat-correct-5d8f1';
const WRONG = 'pat-wrong-77aa9';
const CALLBACK = 'http://localhost:1/oauth/callback';
const NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const GROUP = { id: 'g', name: '甲' };
const CLIENT: CatalogClient = {
  fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }], keyUrl: 'https://example.test/clients',
  group: GROUP, params: { access_type: 'offline', prompt: 'consent' },
};

type Reply = McpResponse & Partial<McpAuthorizeResponse> & { error?: string };

async function setup() {
  const remote = await startFakeBearerMcp(KEY);
  const oauth = await startFakeOauthMcp();
  cleanups.push(() => remote.close(), () => oauth.close());
  // 邮件自己写了权限；日历没写，取对方公布的。两家有一个权限重名，并集里只出现一次。
  oauth.own.scopes.cal = ['cal.read', 'mail.read'];
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-join-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), '# 外部工具\n');
  const calls = join(dataDir, 'calls.jsonl'); writeFileSync(calls, '');
  const items = new Map<string, string>();
  const secrets: BlobStore = { get: async (a) => items.get(a), set: async (a, t) => { items.set(a, t); }, delete: async (a) => { items.delete(a); } };

  // 测试自己的目录：指向本机的替身，不碰真服务。
  const catalog: CatalogEntry[] = [
    { id: 'keyed', name: '要钥匙', blurb: '填一格', category: '甲', fields: [{ id: 'token', label: '令牌', secret: true }], keyUrl: 'https://example.test/keys',
      spec: (v) => ({ url: remote.url, headers: { Authorization: `Bearer ${v.token}` } }) } satisfies FilledEntry,
    { id: 'homey', name: '带地址', blurb: '填两格', category: '甲', fields: [{ id: 'url', label: '地址' }, { id: 'token', label: '令牌', secret: true }],
      spec: (v) => ({ url: new URL('/mcp', v.url).href, headers: { Authorization: `Bearer ${v.token}` } }) } satisfies FilledEntry,
    { id: 'click', name: '点一下', blurb: '不用填', category: '乙', fields: [], spec: () => ({ command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: calls } }) } satisfies FilledEntry,
    { id: 'plain', name: '直接授权', blurb: '动态注册', category: '丙', url: oauth.url('plain') } satisfies OAuthEntry,
    { id: 'gm', name: '甲 邮件', blurb: '自备', category: '丁', url: oauth.ownUrl('gm'), client: { ...CLIENT, scope: 'mail.read mail.send' } } satisfies OAuthEntry,
    { id: 'cal', name: '甲 日历', blurb: '同组', category: '丙', url: oauth.ownUrl('cal'), client: CLIENT } satisfies OAuthEntry,
    { id: 'xx', name: '乙推', blurb: '自备带范围', category: '丁', url: oauth.ownUrl('xx'),
      client: { fields: [{ id: 'client_id', label: 'Client ID' }], keyUrl: 'https://example.test/x', scope: 'read.a write.b offline.access' } } satisfies OAuthEntry,
  ];
  return { remote, oauth, dataDir, items, secrets, catalog, calls, file: () => readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8') };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function boot(s: Setup) {
  const logs: object[] = [];
  const hub: McpHub = await startMcp({
    callbackUrl: () => CALLBACK, dataDir: s.dataDir, env: { PATH: process.env.PATH, HOME: s.dataDir },
    log: (e) => logs.push(e), approve: async () => ({ allow: false, reason: '' }), secrets: s.secrets, catalog: s.catalog,
  });
  cleanups.push(() => hub.close());
  const app = new Hono();
  mountMcp(app, { mcp: hub, emit: () => {} });
  const raws: string[] = [];
  const req = async (method: string, path: string, body?: object) => {
    const r = await app.request(path.startsWith('/oauth') ? path : `/api/settings/mcp${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    const raw = await r.text(); raws.push(raw);
    return { status: r.status, raw, body: (raw.startsWith('{') ? JSON.parse(raw) : {}) as Reply };
  };
  const join = (id: string, values: Record<string, string>) => req('POST', `/${id}/join`, { values });
  const grant = async (url: string) => {
    const hop = await fetch(url, { redirect: 'manual' });
    const to = new URL(hop.headers.get('location') as string);
    return req('GET', to.pathname + to.search);
  };
  const row = async (id: string) => (await req('GET', '')).body.catalog.find((c) => c.id === id);
  return { hub, logs, raws, req, join, grant, row };
}

const yaml = (s: Setup) => load(s.file()) as { servers: Record<string, Record<string, unknown>> };

it('填一格就连：连上后出现在「已连接」，目录那行变 connected，文件里存地址和请求头', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.join('keyed', { token: KEY });
  expect(r.status).toBe(200);
  expect(r.body.servers).toMatchObject([{ name: 'keyed', state: 'on', tools: [{ name: 'whoami' }] }]);
  expect(r.body.catalog.find((e) => e.id === 'keyed')?.state).toBe('connected');
  expect(yaml(s).servers.keyed).toMatchObject({ url: s.remote.url, headers: { Authorization: `Bearer ${KEY}` } });
  expect(s.file().startsWith('# 外部工具\n')).toBe(true);
});

it('填两格：地址和令牌一起拼进规格', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.join('homey', { url: s.remote.base, token: KEY });
  expect(r.body.servers.map((x) => x.name)).toEqual(['homey']);
  expect(yaml(s).servers.homey).toMatchObject({ url: s.remote.url, headers: { Authorization: `Bearer ${KEY}` } });
});

it('没格子的点一下就连（stdio），不用给值', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.join('click', {});
  expect(r.status).toBe(200);
  expect(r.body.servers).toMatchObject([{ name: 'click', state: 'on' }]);
  expect(r.body.servers[0]?.tools.map((t) => t.name)).toContain('search_notes');
  expect(yaml(s).servers.click).toMatchObject({ command: process.execPath });
});

it('填错的几种：不是这类服务、重名、没填、地址不对、钥匙不对；都不存任何东西，也不回显填的值', async () => {
  const s = await setup(); const c = await boot(s);
  const before = s.file();

  expect(await c.join('plain', { token: 'x' })).toMatchObject({ status: 404, body: { error: '没有这个服务' } });
  expect(await c.join('nope', {})).toMatchObject({ status: 404, body: { error: '没有这个服务' } });
  expect(await c.join('keyed', {})).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.join('keyed', { token: '   ' })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.join('homey', { url: s.remote.base, token: '' })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.join('homey', { url: 'ftp://nonsense', token: 'secret-in-bad-url-1' })).toMatchObject({ status: 400, body: { error: '地址不对' } });
  expect(await c.join('homey', { url: '不是地址', token: 'secret-in-bad-url-2' })).toMatchObject({ status: 400, body: { error: '地址不对' } });
  const wrong = await c.join('keyed', { token: WRONG });
  expect(wrong).toMatchObject({ status: 400, body: { error: '钥匙不对，或者没有权限' } });

  expect(s.file()).toBe(before);
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect((await c.row('keyed'))?.state).toBe('available');
  const everything = JSON.stringify([c.raws, c.logs]);
  for (const v of [WRONG, 'secret-in-bad-url-1', 'secret-in-bad-url-2']) expect(everything).not.toContain(v);

  expect((await c.join('keyed', { token: KEY })).status).toBe(200);
  expect(await c.join('keyed', { token: KEY })).toMatchObject({ status: 400, body: { error: '已经有一台同名的连接器' } });
});

it('填对的值也不会回给看板、不进日志；目录那行只带格子的 id/标签/是否保密和钥匙去哪拿', async () => {
  const s = await setup(); const c = await boot(s);
  await c.join('keyed', { token: KEY });
  const { raw, body } = await c.req('GET', '');
  expect(JSON.stringify([raw, c.raws.slice(0, -1), c.logs])).not.toContain(KEY);
  expect(raw).not.toContain(s.remote.url);

  const fresh = await boot(await setup());
  const view = (await fresh.req('GET', '')).body.catalog;
  const by = (id: string) => view.find((e) => e.id === id);
  expect(by('keyed')).toMatchObject({ fields: [{ id: 'token', label: '令牌', secret: true }], keyUrl: 'https://example.test/keys' });
  expect(by('keyed')).not.toHaveProperty('callback');
  expect(by('homey')?.fields).toEqual([{ id: 'url', label: '地址' }, { id: 'token', label: '令牌', secret: true }]);
  expect(by('click')?.fields).toEqual([]);
  expect(by('plain')).not.toHaveProperty('fields');
  expect(by('plain')).not.toHaveProperty('keyUrl');
  expect(by('plain')).not.toHaveProperty('callback');
  expect(by('g')).toMatchObject({ fields: [{ id: 'client_id' }, { id: 'client_secret', secret: true }], keyUrl: 'https://example.test/clients', callback: CALLBACK });
  expect(JSON.stringify(view)).not.toContain('"spec"');
  expect(JSON.stringify(view)).not.toContain('"url":');
  expect(body.catalog.length).toBe(s.catalog.length - 1);
});

const SECRET = 'byo-secret-xyz';
/** 填好整组的客户端，回授权页地址。 */
const startGroup = async (s: Setup, c: Awaited<ReturnType<typeof boot>>) => {
  s.oauth.own.secret = SECRET;
  return c.join('g', { client_id: 'byo-client', client_secret: SECRET });
};
const stored = (s: Setup, id: string) => JSON.parse(s.items.get(`mcp-${id}`) as string) as { client: Record<string, string>; tokens?: { access_token: string } };

it('同组的几家在目录里合成一行：名字是组的，说明是成员名，带客户端两格、钥匙地址、回调地址；位置和分类跟第一家', async () => {
  const s = await setup(); const c = await boot(s);
  const view = (await c.req('GET', '')).body.catalog;
  expect(view.map((e) => e.id)).toEqual(['keyed', 'homey', 'click', 'plain', 'g', 'xx']);
  expect(view.find((e) => e.id === 'g')).toMatchObject({
    name: '甲', blurb: '邮件、日历', category: '丁', state: 'available',
    fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }], keyUrl: 'https://example.test/clients', callback: CALLBACK,
  });
  expect(view.some((e) => e.id === 'gm' || e.id === 'cal')).toBe(false);
});

it('在组那一行填客户端换一个授权页地址：权限是各家的并集、没有 resource、带额外参数；行变 pending，钥匙串里没有组名那一条', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await startGroup(s, c);
  expect(r.status).toBe(200);
  expect(r.body.catalog.find((e) => e.id === 'g')?.state).toBe('pending');
  expect(r.body.servers).toEqual([]);
  const url = new URL(r.body.url as string);
  expect(url.origin + url.pathname).toBe(`${new URL(s.oauth.ownUrl('gm')).origin}/own/authorize`);
  expect(url.searchParams.get('client_id')).toBe('byo-client');
  expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect([...(url.searchParams.get('scope') ?? '').split(' ')].sort()).toEqual(['cal.read', 'mail.read', 'mail.send']);
  expect(url.searchParams.has('resource')).toBe(false);
  expect(url.searchParams.get('access_type')).toBe('offline');
  expect(url.searchParams.get('prompt')).toBe('consent');
  expect([...s.items.keys()]).toEqual([]);
  expect(JSON.stringify(c.raws)).not.toContain(SECRET);
});

it('授权页收到的请求就是那个地址上的参数（客户端、并集权限、没有 resource）', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await startGroup(s, c);
  await c.grant(r.body.url as string);
  const asked = s.oauth.ownAuthorizes.at(-1) as Record<string, string>;
  expect(asked).toMatchObject({ client_id: 'byo-client', redirect_uri: CALLBACK, access_type: 'offline' });
  expect(asked.scope?.split(' ').sort()).toEqual(['cal.read', 'mail.read', 'mail.send']);
  expect(asked).not.toHaveProperty('resource');
});

it('同意后整组一起连上：回调页写组名已连接，各家各自列得出工具，文件里各一条 oauth 不含令牌和客户端，钥匙串每家一条带客户端和令牌', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await startGroup(s, c);
  const page = await c.grant(r.body.url as string);
  expect(page.raw).toContain('甲 已连接');

  const servers = (await c.req('GET', '')).body.servers;
  expect(servers.map((x) => x.name).sort()).toEqual(['cal', 'gm']);
  for (const x of servers) expect(x.tools.map((t) => t.name), x.name).toContain('search');
  expect((await c.row('g'))).toMatchObject({ state: 'connected', blurb: '邮件、日历' });

  for (const id of ['gm', 'cal']) {
    expect(yaml(s).servers[id]).toEqual(expect.objectContaining({ url: s.oauth.ownUrl(id), oauth: true }));
    expect(stored(s, id).client).toMatchObject({ client_id: 'byo-client', client_secret: SECRET });
    expect(stored(s, id).tokens?.access_token).toBeTruthy();
  }
  expect([...s.items.keys()].sort()).toEqual(['mcp-cal', 'mcp-gm']);
  expect(s.file()).not.toContain('at-');
  expect(s.file()).not.toContain('byo-client');
  expect(s.file()).not.toContain(SECRET);
  expect(s.oauth.registrations).toEqual([]);
});

it('令牌只给了部分权限：只连上沾边的那家；行还是可用，说明只剩没连上的、格子为空，再点一次用存着的客户端重新走整组授权', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'mail.send';
  const r = await startGroup(s, c);
  expect((await c.grant(r.body.url as string)).raw).toContain('甲 已连接');
  expect((await c.req('GET', '')).body.servers.map((x) => x.name)).toEqual(['gm']);
  expect(await c.row('g')).toMatchObject({ state: 'available', blurb: '日历', fields: [], callback: CALLBACK });
  expect(s.items.has('mcp-cal')).toBe(false);

  s.oauth.own.tokenScope = undefined;
  const again = await c.join('g', {});
  expect(again.status).toBe(200);
  expect(new URL(again.body.url as string).searchParams.get('client_id')).toBe('byo-client');
  expect((await c.grant(again.body.url as string)).raw).toContain('甲 已连接');
  expect((await c.req('GET', '')).body.servers.map((x) => x.name).sort()).toEqual(['cal', 'gm']);
  expect(stored(s, 'cal').client).toMatchObject({ client_id: 'byo-client', client_secret: SECRET });
  expect((await c.row('g'))?.state).toBe('connected');
});

it('令牌给的权限和哪家都不沾边：回调页「没连上」「没有授权」，原因挂在那一行，什么都没连', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'other.thing';
  const r = await startGroup(s, c);
  const page = await c.grant(r.body.url as string);
  expect(page.raw).toContain('连接失败');
  expect(page.raw).toContain('没有授权');
  expect(await c.row('g')).toMatchObject({ state: 'available', why: '没有授权' });
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect(s.items.has('mcp-gm')).toBe(false);
});

it('授权页点拒绝：回调页「没有授权」，原因挂在那一行；再点连接原因清掉', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.mode = 'deny';
  const r = await startGroup(s, c);
  const page = await c.grant(r.body.url as string);
  expect(page.raw).toContain('连接失败');
  expect(page.raw).toContain('没有授权');
  expect(await c.row('g')).toMatchObject({ state: 'available', why: '没有授权' });

  const retry = await c.join('g', { client_id: 'byo-client', client_secret: SECRET });
  const row = retry.body.catalog.find((e) => e.id === 'g');
  expect(row?.why).toBeUndefined();
  expect(row?.state).toBe('pending');
});

it('重新连接组里的一台：给整组的授权页地址，用存着的客户端，不用再填；同意后令牌换新', async () => {
  const s = await setup(); const c = await boot(s);
  const first = await startGroup(s, c);
  await c.grant(first.body.url as string);
  const old = stored(s, 'gm').tokens?.access_token;

  const again = await c.req('POST', '/gm/authorize');
  expect(again.status).toBe(200);
  const url = new URL(again.body.url as string);
  expect(url.searchParams.get('client_id')).toBe('byo-client');
  expect(url.searchParams.get('prompt')).toBe('consent');
  expect(url.searchParams.has('resource')).toBe(false);
  expect([...(url.searchParams.get('scope') ?? '').split(' ')].sort()).toEqual(['cal.read', 'mail.read', 'mail.send']);
  expect((await c.row('g'))?.state).toBe('pending');

  await c.grant(again.body.url as string);
  const fresh = stored(s, 'gm').tokens?.access_token;
  expect(fresh).toBeTruthy();
  expect(fresh).not.toBe(old);
  expect(stored(s, 'gm').client.client_id).toBe('byo-client');
});

it('移除组里的一台：只删它自己的钥匙串条目，那行说明里加回它，别的几台不受影响', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await startGroup(s, c);
  await c.grant(r.body.url as string);

  expect((await c.req('DELETE', '/cal')).status).toBe(200);
  expect([...s.items.keys()]).toEqual(['mcp-gm']);
  expect(Object.keys(yaml(s).servers)).toEqual(['gm']);
  const servers = (await c.req('GET', '')).body.servers;
  expect(servers).toMatchObject([{ name: 'gm', state: 'on' }]);
  expect(await c.row('g')).toMatchObject({ state: 'available', blurb: '日历', fields: [] });
});

it('组 id 走 /authorize 是 404；组那一行 /join 没填 client_id（组里还没有连着的）是参数无效；组里的一家不单独 join', async () => {
  const s = await setup(); const c = await boot(s);
  expect((await c.req('POST', '/g/authorize')).status).toBe(404);
  expect((await c.req('POST', '/gm/authorize')).status).toBe(404);
  expect(await c.join('g', {})).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.join('g', { client_secret: 'only-secret' })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.join('gm', { client_id: 'byo-client' })).toMatchObject({ status: 404, body: { error: '没有这个服务' } });
  expect(s.items.size).toBe(0);
});

it('组里一家连不上：行上写连不上哪台，不说「没实现授权元数据」', async () => {
  const s = await setup();
  const gone = await startFakeOauthMcp(); const dead = new URL(gone.ownUrl('cal')); await gone.close();
  (s.catalog.find((e) => e.id === 'cal') as OAuthEntry).url = dead.href;
  const c = await boot(s);
  const r = await c.join('g', { client_id: 'byo-client', client_secret: 'byo-secret' });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(new RegExp(`^连不上 ${dead.host.replace('.', '\\.')}（ECONNREFUSED）$`));
  expect((await c.row('g'))?.why).toBe(r.body.error);
});

it('自备客户端：只填 client_id（没有密钥）也能连；填了不认识的 client_id，授权页拒绝', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.join('xx', { client_id: 'byo-client' });
  expect(r.status).toBe(200);
  const url = new URL(r.body.url as string);
  expect(url.searchParams.get('scope')).toBe('read.a write.b offline.access');
  expect(url.searchParams.has('access_type')).toBe(false);
  expect((await c.grant(r.body.url as string)).raw).toContain('乙推 已连接');
  expect(JSON.parse(s.items.get('mcp-xx') as string).client).toMatchObject({ client_id: 'byo-client' });
  expect(JSON.parse(s.items.get('mcp-xx') as string).client.client_secret).toBeUndefined();

  const s2 = await setup(); const c2 = await boot(s2);
  const bad = await c2.join('xx', { client_id: 'someone-else' });
  const hop = await fetch(bad.body.url as string, { redirect: 'manual' });
  expect(hop.status).toBe(400);
  expect((await c2.row('xx'))?.state).toBe('pending');
});

it('自备客户端（没有组）的目录项不走 /authorize（要先 join）；移除时钥匙串里那条也删掉', async () => {
  const s = await setup(); const c = await boot(s);
  expect((await c.req('POST', '/xx/authorize')).status).toBe(404);
  const first = await c.join('xx', { client_id: 'byo-client' });
  await c.grant(first.body.url as string);
  expect(s.items.has('mcp-xx')).toBe(true);

  const old = stored(s, 'xx').tokens?.access_token;
  const again = await c.req('POST', '/xx/authorize');
  expect(again.status).toBe(200);
  expect(new URL(again.body.url as string).searchParams.get('client_id')).toBe('byo-client');
  expect(stored(s, 'xx').tokens).toBeUndefined();
  await c.grant(again.body.url as string);
  expect(stored(s, 'xx').tokens?.access_token).not.toBe(old);

  const gone = await c.req('DELETE', '/xx');
  expect(gone.status).toBe(200);
  expect(s.items.has('mcp-xx')).toBe(false);
  expect(s.file()).not.toContain('xx');
  expect((await c.row('xx'))?.state).toBe('available');
});

it('直接网页授权那种不受影响：动态注册、没有 fields', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.req('POST', '/plain/authorize');
  expect(r.status).toBe(200);
  expect((await c.grant(r.body.url as string)).raw).toContain('直接授权 已连接');
  expect(s.oauth.registrations).toHaveLength(1);
  expect((await c.join('plain', {})).status).toBe(404);
});

it('真目录的静态检查：id 唯一且合规；每家恰好是三种之一；自备客户端的格子只有 client_id / client_secret', () => {
  const ids = CATALOG.map((e) => e.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id, id).toMatch(NAME);
  for (const e of CATALOG) {
    const plain = 'url' in e && !e.client;
    const own = 'url' in e && e.client !== undefined;
    const fill = 'fields' in e;
    expect([plain, own, fill].filter(Boolean), e.id).toHaveLength(1);
    if ('url' in e && e.client) {
      for (const f of e.client.fields) expect(['client_id', 'client_secret'], e.id).toContain(f.id);
      expect(e.client.fields.map((f) => f.id), e.id).toContain('client_id');
      expect(e.client.keyUrl, e.id).toMatch(/^https:\/\//);
    }
    if ('fields' in e) {
      for (const f of e.fields) expect(f.id && f.label, e.id).toBeTruthy();
      if (e.fields.length > 0) expect(e.keyUrl ?? '', e.id).toMatch(/^$|^https:\/\//);
    }
  }
  const google = CATALOG.filter((e): e is OAuthEntry => 'url' in e && e.client?.group?.id === 'google');
  expect(google.length).toBeGreaterThan(1);
  for (const g of google) expect(g.client?.params).toEqual({ access_type: 'offline', prompt: 'consent' });
});
