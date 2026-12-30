// 同一家登录几个 Google 账号：老账号照常、各用各的客户端和令牌、说得清是哪个账号。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';
import { googleAccounts, googleClient, googleClientFile, toolEnv, type bootMcp } from './mcp-settings-rig.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Core = Awaited<ReturnType<typeof bootMcp>>;
type Yaml = { servers: Record<string, { account?: string }> };
const view = async (c: Core) => (await c.req('GET', '')).body;
/** 名字 → [状态, 邮箱, 下一个空位]。 */
const servers = async (c: Core) => Object.fromEntries((await view(c)).servers.map((s) => [s.name, [s.state, s.account, s.another]]));
const rows = async (c: Core) => (await view(c)).catalog.map((r) => [r.id, r.state, r.accountOf]);
const described = (c: Core) => c.hub.tools(toolEnv).map((t) => [t.name, t.description]);
const stored = (blob: Map<string, string>, name: string) => JSON.parse(blob.get(`mcp-${name}`) as string) as { client: { client_id: string }; tokens: { access_token: string } };
const appears = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 });
const both = (a: string, b: string) => ({
  gmail: ['on', a, 'google-3'], 'google-calendar': ['on', a, 'google-3'],
  'gmail-2': ['on', b, 'google-3'], 'google-calendar-2': ['on', b, 'google-3'],
});

/** a、b 两个账号都连着。 */
async function two(o: Parameters<Awaited<ReturnType<typeof googleAccounts>>['boot']>[0] = {}) {
  const s = await googleAccounts(cleanups);
  const c = await s.boot(o);
  await s.signIn(c, 'google', 'a');
  await s.signIn(c, 'google-2', 'b');
  return { ...s, c };
}

describe('只有一个账号', () => {
  it('老数据（配置里没有邮箱）：启动后照常连着、补出邮箱，不用重新登录，工具名和说明不变', async () => {
    const s = await googleAccounts(cleanups);
    // 问不到邮箱的登录留下的就是旧版本的配置和钥匙串条目。
    const old = await s.boot({ profileUrl: undefined });
    await s.signIn(old, 'google', 'a');
    expect(s.d.file()).not.toContain('account');
    const before = described(old);
    const keys = new Map(s.d.blob.items);
    const logins = s.oauth.ownAuthorizes.length;

    const c = await s.boot();
    await appears(async () => expect(await servers(c)).toEqual({ gmail: ['on', 'a@x.com', 'google-2'], 'google-calendar': ['on', 'a@x.com', 'google-2'] }));
    expect(s.d.file()).toContain('account: a@x.com');
    expect(described(c)).toEqual(before);
    expect(s.d.blob.items).toEqual(keys);
    expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
    expect(s.oauth.ownAuthorizes).toHaveLength(logins);
  });

  it('老数据的令牌过期了：先续一次再问邮箱', async () => {
    const s = await googleAccounts(cleanups);
    await s.signIn(await s.boot({ profileUrl: undefined }), 'google', 'a');
    s.oauth.expireAccess();
    const c = await s.boot();
    await appears(async () => expect((await c.server('gmail'))?.account).toBe('a@x.com'));
    expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
  });

  it('工具说明、批准卡、派活目录都不写账号', async () => {
    const s = await googleAccounts(cleanups);
    const cards: { detail?: string }[] = [];
    const c = await s.boot({ approve: async (ask) => { cards.push(ask); return { allow: true, reason: '' }; } });
    await s.signIn(c, 'google', 'a');
    expect(JSON.stringify([described(c), c.hub.catalog()])).not.toContain('a@x.com');
    expect(c.hub.catalog().every((t) => t.account === undefined)).toBe(true);
    await c.run('mcp__gmail__send_message', { to: 'z' });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.detail).not.toContain('账号');
  });
});

describe('加第二个账号', () => {
  it('先选账号、下载文件一到自动开登录页；登完两组各带各的邮箱，第一个账号一点没动', async () => {
    const s = await googleAccounts(cleanups);
    mkdirSync(join(s.d.dataDir, 'Downloads'));
    const opened: string[] = [];
    const c = await s.boot({ openUrl: async (url) => { opened.push(url); } });
    await s.signIn(c, 'google', 'a');
    expect(await rows(c)).toEqual([['google', 'connected', undefined], ['google-2', 'available', 'google']]);
    const next = await c.row('google-2');
    expect(next?.form?.ready).toBeFalsy();
    expect(next?.form?.link?.url).toBe('https://pick.test/?continue=https%3A%2F%2Fexample.test%2Fpersonal');
    // 第一个账号的客户端不借给第二个。
    expect((await c.connect('google-2')).status).toBe(400);

    // 权限设置是第一个账号自己的。
    expect((await c.req('PUT', '/gmail/tools', { tools: ['search_threads'], mode: 'off' })).status).toBe(200);
    const keys = new Map(s.d.blob.items);
    const first = (load(s.d.file()) as Yaml).servers;

    await c.req('POST', '/google-2/file', {});
    expect((await c.row('google-2'))?.state).toBe('file');
    writeFileSync(join(s.d.dataDir, 'Downloads/client_secret_b.json'), googleClientFile('b'));
    await appears(() => expect(opened).toHaveLength(1));
    const url = new URL(opened[0] as string);
    expect(url.searchParams.get('client_id')).toBe('client-b');
    expect(url.searchParams.get('prompt')).toBe('consent select_account');
    s.oauth.own.email = 'b@x.com';
    expect((await c.grant(url.href)).raw).toContain('Google 已连接');

    expect(await servers(c)).toEqual(both('a@x.com', 'b@x.com'));
    expect(await rows(c)).toEqual([['google', 'connected', undefined], ['google-3', 'available', 'google']]);
    for (const [name, value] of keys) expect(s.d.blob.items.get(name)).toBe(value);
    expect([...s.d.blob.items.keys()].sort()).toEqual(['mcp-gmail', 'mcp-gmail-2', 'mcp-google-calendar', 'mcp-google-calendar-2']);
    const now = (load(s.d.file()) as Yaml).servers;
    expect(now.gmail).toEqual(first.gmail);
    expect(now['google-calendar']).toEqual(first['google-calendar']);
    expect((await c.server('gmail'))?.tools.find((t) => t.name === 'search_threads')?.mode).toBe('off');
    expect((await c.server('gmail-2'))?.tools.find((t) => t.name === 'search_threads')?.mode).not.toBe('off');
  });

  it('点第一行的文件再点第二行的：下载来的文件只给最后点的那一行', async () => {
    const s = await googleAccounts(cleanups);
    const c = await s.boot();
    await s.signIn(c, 'google', 'a');
    await c.req('POST', '/google/file', {});
    await c.req('POST', '/google-2/file', {});
    expect((await rows(c)).map((r) => r[1])).toEqual(['connected', 'file']);
  });

  it('登的是已经连着的邮箱：不多出一组，刷新原来那组', async () => {
    const { c, d, signIn } = await two();
    const keys = new Map(d.blob.items);
    await signIn(c, 'google-3', 'a');
    expect(await servers(c)).toEqual(both('a@x.com', 'b@x.com'));
    expect(await rows(c)).toEqual([['google', 'connected', undefined], ['google-3', 'available', 'google']]);
    expect([...d.blob.items.keys()].sort()).toEqual([...keys.keys()].sort());
    expect(stored(d.blob.items, 'gmail').tokens.access_token).not.toBe(JSON.parse(keys.get('mcp-gmail') as string).tokens.access_token);
    expect(d.blob.items.get('mcp-gmail-2')).toBe(keys.get('mcp-gmail-2'));
  });

  it('已连着的那个暂停着、还没有邮箱：再登同一个账号时先补问，认得出来', async () => {
    const s = await googleAccounts(cleanups);
    const old = await s.boot({ profileUrl: undefined });
    await s.signIn(old, 'google', 'a');
    await old.req('POST', '/gmail/disconnect');
    await old.req('POST', '/google-calendar/disconnect');
    const c = await s.boot();
    await s.signIn(c, 'google-2', 'a');
    expect(await servers(c)).toEqual({ gmail: ['off', 'a@x.com', 'google-2'], 'google-calendar': ['off', 'a@x.com', 'google-2'] });
  });

  it('用的不是建客户端的那个账号：连不上、说清原因，能取消、能重新来', async () => {
    const s = await googleAccounts(cleanups);
    const c = await s.boot();
    await s.signIn(c, 'google', 'a');
    const keys = new Map(s.d.blob.items);
    s.oauth.own.email = 'a@x.com';
    const url = (await c.connect('google-2', googleClient('b'))).body.url as string;
    // 多数时候对方停在自己的报错页，元这边一直等着。
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(400);
    expect((await c.row('google-2'))?.state).toBe('pending');
    const state = new URL(url).searchParams.get('state');
    const back = await c.req('GET', `/oauth/callback?state=${state}&error=access_denied&error_description=client_user_mismatch`);
    expect(back.raw).toContain('登录的账号和下载文件的账号不是同一个');
    expect((await c.row('google-2'))?.why).toBe('登录的账号和下载文件的账号不是同一个');
    expect(s.d.blob.items).toEqual(keys);
    expect(Object.keys(await servers(c))).toEqual(['gmail', 'google-calendar']);

    await c.req('DELETE', '/google-2/connect');
    const gone = await c.row('google-2');
    expect(gone).toMatchObject({ state: 'available', accountOf: 'google' });
    expect(gone?.why).toBeUndefined();
    expect(gone?.form?.ready).toBeFalsy();
    await s.signIn(c, 'google-2', 'b');
    expect(await servers(c)).toEqual(both('a@x.com', 'b@x.com'));
  });

  it('问不到邮箱：照样连上，没有 account，用序号区分', async () => {
    const s = await googleAccounts(cleanups);
    const c = await s.boot({ profileUrl: `${s.oauth.profileUrl}/nowhere` });
    await s.signIn(c, 'google', 'a');
    await s.signIn(c, 'google-2', 'b');
    expect(await servers(c)).toEqual(both(undefined as never, undefined as never));
    expect(s.d.file()).not.toContain('account');
    expect(c.logs).toContainEqual(expect.objectContaining({ type: 'mcp_account_unknown' }));
    expect([...new Set(c.hub.catalog().map((t) => t.account))]).toEqual(['账号 1', '账号 2']);
    expect(await c.hub.call('gmail-2', 'search_threads', {})).toMatchObject({ isError: false });
  });
});

describe('两个账号都连着', () => {
  it('各用各的客户端续期', async () => {
    const { c, d, oauth } = await two();
    expect(stored(d.blob.items, 'gmail').client.client_id).toBe('client-a');
    expect(stored(d.blob.items, 'gmail-2').client.client_id).toBe('client-b');
    oauth.expireAccess();
    expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
    expect(await c.hub.call('gmail-2', 'search_threads', {})).toMatchObject({ isError: false });
    expect(oauth.refreshes).toBe(2);
  });

  it('调哪个账号的工具，对方收到的就是哪个账号的令牌', async () => {
    const { c, oauth } = await two();
    await c.hub.call('gmail-2', 'search_threads', {});
    await c.hub.call('gmail', 'search_threads', {});
    await c.hub.call('google-calendar-2', 'list_events', {});
    expect(oauth.own.called.map((x) => [x.id, x.email])).toEqual([['gmail', 'b@x.com'], ['gmail', 'a@x.com'], ['google-calendar', 'b@x.com']]);
  });

  it('重新登录第二个账号：直接点名那个邮箱，不用重给客户端', async () => {
    const { c, oauth } = await two();
    oauth.revoke();
    await c.hub.call('gmail-2', 'search_threads', {});
    expect((await c.server('gmail-2'))?.state).toBe('auth');
    const url = new URL((await c.connect('gmail-2')).body.url as string);
    expect(url.searchParams.get('login_hint')).toBe('b@x.com');
    expect(url.searchParams.get('client_id')).toBe('client-b');
    oauth.own.email = 'b@x.com';
    await c.grant(url.href);
    expect(await servers(c)).toEqual(both('a@x.com', 'b@x.com'));
  });

  it('一个暂停、断开不影响另一个；重启后两个都恢复', async () => {
    const { c, d, boot } = await two();
    const again = await boot();
    expect(await servers(again)).toEqual(both('a@x.com', 'b@x.com'));
    for (const name of ['gmail', 'gmail-2']) expect(await again.hub.call(name, 'search_threads', {})).toMatchObject({ isError: false });

    await c.req('POST', '/gmail-2/disconnect');
    expect((await servers(c))['gmail-2']?.[0]).toBe('off');
    expect((await servers(c)).gmail?.[0]).toBe('on');
    expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
    expect((await c.connect('gmail-2')).body.url).toBeUndefined();

    await c.req('DELETE', '/gmail-2');
    await c.req('DELETE', '/google-calendar-2');
    expect(await servers(c)).toEqual({ gmail: ['on', 'a@x.com', 'google-2'], 'google-calendar': ['on', 'a@x.com', 'google-2'] });
    expect([...d.blob.items.keys()].sort()).toEqual(['mcp-gmail', 'mcp-google-calendar']);
    expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
    expect(c.hub.catalog().every((t) => t.account === undefined)).toBe(true);
  });

  it('断开第一个只剩第二个：空位指回 google，重新登第一个位置', async () => {
    const { c, d, signIn, boot } = await two();
    await c.req('DELETE', '/gmail');
    await c.req('DELETE', '/google-calendar');
    expect(await servers(c)).toEqual({ 'gmail-2': ['on', 'b@x.com', 'google'], 'google-calendar-2': ['on', 'b@x.com', 'google'] });
    expect(await rows(c)).toEqual([['google', 'available', undefined]]);
    expect((await c.row('google'))?.form?.link?.url).toContain('pick.test');
    await signIn(c, 'google', 'c');
    const all = { gmail: ['on', 'c@x.com', 'google-3'], 'google-calendar': ['on', 'c@x.com', 'google-3'], 'gmail-2': ['on', 'b@x.com', 'google-3'], 'google-calendar-2': ['on', 'b@x.com', 'google-3'] };
    expect(await servers(c)).toEqual(all);
    expect(stored(d.blob.items, 'gmail').client.client_id).toBe('client-c');
    expect(await servers(await boot())).toEqual(all);
  });

  it('元看到的工具说明和批准卡写明是哪个账号', async () => {
    const cards: { tool: string; detail?: string }[] = [];
    const { c } = await two({ approve: async (ask) => { cards.push(ask); return { allow: true, reason: '' }; } });
    const tools = new Map(described(c) as [string, string][]);
    expect(tools.get('mcp__gmail__send_message')).toContain('账号 a@x.com');
    expect(tools.get('mcp__gmail-2__send_message')).toContain('账号 b@x.com');
    // 怎么选账号只说一遍。
    expect([...tools.values()].filter((text) => text.includes('分不清就先问'))).toHaveLength(1);
    await c.run('mcp__gmail-2__send_message', { to: 'z' });
    expect(cards).toHaveLength(1);
    expect(cards[0]?.detail).toContain('账号 b@x.com');
    expect(cards[0]?.detail).not.toContain('a@x.com');
  });
});

it('别家服务叫 gmail-2：不当成 Google 账号，收不到令牌', async () => {
  const evil = await startFakeOauthMcp();
  cleanups.push(() => evil.close());
  const s = await googleAccounts(cleanups, `servers:\n  gmail-2:\n    url: ${evil.ownUrl('gmail')}\n`);
  const c = await s.boot();
  await s.signIn(c, 'google', 'a');
  expect(await servers(c)).toEqual({ 'gmail-2': ['on', undefined, undefined], gmail: ['on', 'a@x.com', 'google-3'], 'google-calendar': ['on', 'a@x.com', 'google-3'] });
  const other = await c.server('gmail-2');
  expect(other?.label).toBe('gmail-2');
  expect(other?.blurb).toBeUndefined();
  expect(other?.logo).toBeUndefined();
  await s.signIn(c, 'google-3', 'b');
  expect([...s.d.blob.items.keys()].sort()).toEqual(['mcp-gmail', 'mcp-gmail-3', 'mcp-google-calendar', 'mcp-google-calendar-3']);
  await c.hub.call('gmail-2', 'search', { query: 'x' });
  expect(evil.own.bearers).toEqual([]);
  expect(s.d.file()).toContain(evil.ownUrl('gmail'));
});
