import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import { CATALOG, type CatalogClient, type CatalogEntry, type FilledEntry, type OAuthEntry } from '../src/agent/mcp-catalog.ts';
import { startFakeBearerMcp } from './fakes/fake-bearer-mcp.ts';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';
import { bootMcp, mcpData } from './mcp-settings-rig.ts';
import { fakeCommand } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const KEY = 'pat-correct-5d8f1';
const WRONG = 'pat-wrong-77aa9';
const CALLBACK = 'http://localhost:1/oauth/callback';
const NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const link = { label: '去拿', url: 'https://example.test/clients' };
const file = { hint: '点下载', label: 'JSON 文件' };
const CLIENT: CatalogClient = {
  fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }], link, file,
  group: { id: 'g', name: '甲' }, params: { access_type: 'offline', prompt: 'consent' },
};

async function setup() {
  const remote = await startFakeBearerMcp(KEY);
  const oauth = await startFakeOauthMcp();
  cleanups.push(() => remote.close(), () => oauth.close());
  // 邮件自己写了权限；日历没写，取对方公布的。两家有一个权限重名，并集里只出现一次。
  oauth.own.scopes.cal = ['cal.read', 'mail.read'];
  const d = mcpData('# 外部工具\n');
  const calls = join(d.dataDir, 'calls.jsonl'); writeFileSync(calls, '');

  // 测试自己的目录：指向本机的替身，不碰真服务。
  const catalog: CatalogEntry[] = [
    { id: 'keyed', name: '要钥匙', blurb: '填一格', category: '甲', fields: [{ id: 'token', label: '令牌', secret: true }], link,
      spec: (v) => ({ url: remote.url, headers: { Authorization: `Bearer ${v.token}` } }) } satisfies FilledEntry,
    { id: 'homey', name: '带地址', blurb: '填两格', category: '甲', fields: [{ id: 'url', label: '地址' }, { id: 'token', label: '令牌', secret: true }],
      spec: (v) => ({ url: new URL('/mcp', v.url).href, headers: { Authorization: `Bearer ${v.token}` } }) } satisfies FilledEntry,
    { id: 'click', name: '点一下', blurb: '不用填', category: '乙', fields: [], spec: () => ({ command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: calls } }) } satisfies FilledEntry,
    { id: 'gh', name: '代码仓', blurb: '本机登录', category: '乙', login: 'gh', fields: [{ id: 'token', label: '访问令牌', secret: true }],
      spec: (v) => ({ url: remote.url, headers: (v.token ? { Authorization: `Bearer ${v.token}` } : {}) as Record<string, string> }) } satisfies FilledEntry,
    { id: 'gm', name: '甲 邮件', blurb: '自备', category: '丁', url: oauth.ownUrl('gm'), client: { ...CLIENT, scope: 'mail.read mail.send' } } satisfies OAuthEntry,
    { id: 'cal', name: '甲 日历', blurb: '同组', category: '丙', url: oauth.ownUrl('cal'), client: CLIENT } satisfies OAuthEntry,
    { id: 'xx', name: '乙推', blurb: '自备带范围', category: '丁', url: oauth.ownUrl('xx'),
      client: { fields: [{ id: 'client_id', label: 'Client ID' }], link, register: true, scope: 'read.a write.b offline.access' } } satisfies OAuthEntry,
  ];
  return { ...d, remote, oauth, items: d.blob.items, catalog, calls };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const boot = (s: Setup, env?: NodeJS.ProcessEnv) => bootMcp(cleanups, s, { catalog: s.catalog, ...(env && { env }) });

const yaml = (s: Setup) => load(s.file()) as { servers: Record<string, Record<string, unknown>> };

it('填一格就连：连上后出现在已添加，目录那行变 connected，文件里存地址和请求头', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.connect('keyed', { values: { token: KEY } });
  expect(r.status).toBe(200);
  expect(r.body.servers).toMatchObject([{ name: 'keyed', label: '要钥匙', blurb: '填一格', state: 'on', tools: [{ name: 'whoami' }] }]);
  expect(r.body.catalog.find((e) => e.id === 'keyed')?.state).toBe('connected');
  expect(yaml(s).servers.keyed).toMatchObject({ url: s.remote.url, headers: { Authorization: `Bearer ${KEY}` } });
  expect(s.file().startsWith('# 外部工具\n')).toBe(true);
});

it('填两格：地址和令牌一起拼进规格', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.connect('homey', { values: { url: s.remote.base, token: KEY } });
  expect(r.body.servers.map((x) => x.name)).toEqual(['homey']);
  expect(yaml(s).servers.homey).toMatchObject({ url: s.remote.url, headers: { Authorization: `Bearer ${KEY}` } });
});

it('没格子的点一下就连，不用给值', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.connect('click');
  expect(r.status).toBe(200);
  expect(r.body.servers).toMatchObject([{ name: 'click', state: 'on' }]);
  expect(r.body.servers[0]?.tools.map((t) => t.name)).toContain('search_notes');
  expect(yaml(s).servers.click).toMatchObject({ command: process.execPath });
});

it('填错的几种：没有这家、没填、地址不对、密钥不对；都不存任何东西，也不回显填的值', async () => {
  const s = await setup(); const c = await boot(s);
  const before = s.file();
  const connect = (id: string, values: Record<string, string>) => c.connect(id, { values });

  expect(await connect('nope', {})).toMatchObject({ status: 404, body: { error: '没有这个服务' } });
  expect(await connect('keyed', {})).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await connect('keyed', { token: '   ' })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await connect('homey', { url: s.remote.base, token: '' })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await connect('homey', { url: 'ftp://nonsense', token: 'secret-in-bad-url-1' })).toMatchObject({ status: 400, body: { error: '地址无效' } });
  expect(await connect('homey', { url: '不是地址', token: 'secret-in-bad-url-2' })).toMatchObject({ status: 400, body: { error: '地址无效' } });
  expect(await connect('keyed', { token: WRONG })).toMatchObject({ status: 400, body: { error: '密钥无效，或没有权限' } });

  expect(s.file()).toBe(before);
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect((await c.row('keyed'))?.state).toBe('available');
  const everything = JSON.stringify([c.raws, c.logs]);
  for (const v of [WRONG, 'secret-in-bad-url-1', 'secret-in-bad-url-2']) expect(everything).not.toContain(v);
  expect((await connect('keyed', { token: KEY })).status).toBe(200);
});

it('已经连着的换一把密钥：新的连不上，旧的照旧能用；连得上就换掉', async () => {
  const s = await setup(); const c = await boot(s);
  await c.connect('homey', { values: { url: s.remote.base, token: KEY } });
  const before = s.file();
  expect(await c.connect('homey', { values: { url: s.remote.base, token: WRONG } })).toMatchObject({ status: 400, body: { error: '密钥无效，或没有权限' } });
  expect(s.file()).toBe(before);
  expect((await c.server('homey'))?.state).toBe('on');
  expect(await c.run('mcp__homey__whoami', {})).toContain('主人');

  const other = await startFakeBearerMcp('pat-new-01');
  cleanups.push(() => other.close());
  expect((await c.connect('homey', { values: { url: other.base, token: 'pat-new-01' } })).status).toBe(200);
  expect(yaml(s).servers.homey).toMatchObject({ url: other.url, headers: { Authorization: 'Bearer pat-new-01' } });
});

it('填对的值也不会回给看板、不进日志；目录那行只带格子和去哪拿', async () => {
  const s = await setup(); const c = await boot(s);
  await c.connect('keyed', { values: { token: KEY } });
  const { raw } = await c.req('GET', '');
  expect(JSON.stringify([c.raws, c.logs])).not.toContain(KEY);
  expect(raw).not.toContain(s.remote.url);

  const by = async (id: string) => (await (await boot(await setup())).row(id));
  expect((await by('keyed'))?.form).toEqual({ fields: [{ id: 'token', label: '令牌', secret: true }], link });
  expect((await by('homey'))?.form).toEqual({ fields: [{ id: 'url', label: '地址' }, { id: 'token', label: '令牌', secret: true }] });
  expect(await by('click')).not.toHaveProperty('form');
  expect((await by('g'))?.form).toEqual({ fields: CLIENT.fields, link, file });
  // 回调地址只给要主人登记到客户端上的那种。
  expect((await by('xx'))?.form).toMatchObject({ callback: CALLBACK });
  expect(raw).not.toContain('"spec"');
  expect(raw).not.toContain('"url":"http:');
});

// 假的 gh：logged 时吐令牌，否则和没登录一样退出。Windows 上元用 execFile 起 gh，脚本替身起不了，下面三条跳过。
function fakeGh(token: string | undefined) {
  const home = mkdtempSync(join(tmpdir(), 'yuan-ghhome-'));
  mkdirSync(join(home, '.config/gh'), { recursive: true });
  writeFileSync(join(home, '.config/gh/hosts.yml'), 'github.com:\n');
  const bin = join(home, 'bin'); mkdirSync(bin);
  fakeCommand(bin, 'gh', token ? `echo ${token}` : 'echo not-logged-in >&2\nexit 1');
  return { PATH: [bin, process.env.PATH].join(delimiter), HOME: home };
}

it.skipIf(platform.info.os === 'windows')('本机 gh 登录过：那一家点一下就连上，令牌不进文件、接口和日志；重启后还连着', async () => {
  const s = await setup(); const env = fakeGh(KEY); const c = await boot(s, env);
  expect((await c.row('gh'))?.quick).toBe(true);
  expect(await c.row('keyed')).not.toHaveProperty('quick');
  const r = await c.connect('gh');
  expect(r.status).toBe(200);
  expect(r.body.servers).toMatchObject([{ name: 'gh', state: 'on' }]);
  expect(yaml(s).servers.gh).toEqual({ url: s.remote.url, login: 'gh' });
  expect(s.remote.seen.at(-1)?.auth).toBe(`Bearer ${KEY}`);
  expect(JSON.stringify([s.file(), c.raws, c.logs])).not.toContain(KEY);

  await c.hub.close();
  expect((await (await boot(s, env)).server('gh'))?.state).toBe('on');
});

it.skipIf(platform.info.os === 'windows')('gh 换了令牌：下一次调用自己重连、照样做成', async () => {
  const s = await setup();
  const home = fakeGh(KEY); const c = await boot(s, home);
  await c.connect('gh');
  s.remote.rotate('pat-rotated-02');
  fakeCommand(join(home.HOME, 'bin'), 'gh', 'echo pat-rotated-02');
  expect(await c.hub.call('gh', 'whoami', {})).toMatchObject({ isError: false, text: '主人' });
  expect(s.remote.seen.at(-1)?.auth).toBe('Bearer pat-rotated-02');
  expect((await c.server('gh'))?.state).toBe('on');
});

it.skipIf(platform.info.os === 'windows')('gh 用不了：原因挂在那一行，能再点；什么都不存；这台电脑没有 gh 的登录记录时不给 quick', async () => {
  const s = await setup(); const before = s.file();
  const c = await boot(s, fakeGh(undefined));
  expect(await c.connect('gh')).toMatchObject({ status: 400, body: { error: 'gh 还没有登录' } });
  expect(await c.row('gh')).toMatchObject({ state: 'available', quick: true, why: 'gh 还没有登录' });
  expect(s.file()).toBe(before);
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect((await (await boot(await setup())).row('gh'))).not.toHaveProperty('quick');
});

const SECRET = 'byo-secret-xyz';
/** 填好整组的客户端，回授权页地址。 */
const startGroup = async (s: Setup, c: Awaited<ReturnType<typeof boot>>) => {
  s.oauth.own.secret = SECRET;
  return c.connect('g', { values: { client_id: 'byo-client', client_secret: SECRET } });
};
const stored = (s: Setup, id: string) => JSON.parse(s.items.get(`mcp-${id}`) as string) as { client: Record<string, string>; tokens?: { access_token: string } };

it('同组的几家在目录里合成一行：名字是组的，说明是成员名，带客户端两格和去哪建；位置和分类跟第一家', async () => {
  const s = await setup(); const c = await boot(s);
  const view = (await c.req('GET', '')).body.catalog;
  expect(view.map((e) => e.id)).toEqual(['keyed', 'homey', 'click', 'gh', 'g', 'xx']);
  expect(view.find((e) => e.id === 'g')).toMatchObject({
    name: '甲', blurb: '邮件、日历', category: '丁', state: 'available',
    form: { fields: CLIENT.fields, link, file },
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

it('令牌只给了部分权限：只连上沾边的那家；行还是可用，说明只剩没连上的、不用再填，再点一次用存着的客户端重新走整组授权', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'mail.send';
  const r = await startGroup(s, c);
  expect((await c.grant(r.body.url as string)).raw).toContain('甲 已连接');
  expect((await c.req('GET', '')).body.servers.map((x) => x.name)).toEqual(['gm']);
  expect(await c.row('g')).toMatchObject({ state: 'available', blurb: '日历' });
  expect((await c.row('g'))?.form).toMatchObject({ ready: true });
  expect(s.items.has('mcp-cal')).toBe(false);

  s.oauth.own.tokenScope = undefined;
  const again = await c.connect('g');
  expect(again.status).toBe(200);
  expect(new URL(again.body.url as string).searchParams.get('client_id')).toBe('byo-client');
  expect((await c.grant(again.body.url as string)).raw).toContain('甲 已连接');
  expect((await c.req('GET', '')).body.servers.map((x) => x.name).sort()).toEqual(['cal', 'gm']);
  expect(stored(s, 'cal').client).toMatchObject({ client_id: 'byo-client', client_secret: SECRET });
  expect((await c.row('g'))?.state).toBe('connected');
  expect(await c.row('g')).not.toHaveProperty('form');
});

it('令牌给的权限和哪家都不沾边：回调页说连接失败、「未授权」，原因挂在那一行，什么都没连', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'other.thing';
  const r = await startGroup(s, c);
  const page = await c.grant(r.body.url as string);
  expect(page.raw).toContain('连接失败');
  expect(page.raw).toContain('未授权');
  expect(await c.row('g')).toMatchObject({ state: 'available', why: '未授权' });
  expect((await c.req('GET', '')).body.servers).toEqual([]);
  expect(s.items.has('mcp-gm')).toBe(false);
});

it('授权页点拒绝：回调页「已取消授权」，原因挂在那一行；再点连接原因清掉', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.mode = 'deny';
  const r = await startGroup(s, c);
  const page = await c.grant(r.body.url as string);
  expect(page.raw).toContain('连接失败');
  expect(page.raw).toContain('已取消授权');
  expect(await c.row('g')).toMatchObject({ state: 'available', why: '已取消授权' });

  const retry = await c.connect('g', { values: { client_id: 'byo-client', client_secret: SECRET } });
  const row = retry.body.catalog.find((e) => e.id === 'g');
  expect(row?.why).toBeUndefined();
  expect(row?.state).toBe('pending');
});

it('组里一台的授权被收回：重新连接走整组授权，用存着的客户端，不用再填；同意后令牌换新', async () => {
  const s = await setup(); const c = await boot(s);
  const first = await startGroup(s, c);
  await c.grant(first.body.url as string);
  const old = stored(s, 'gm').tokens?.access_token;
  s.oauth.revoke();
  expect(await c.run('mcp__gm__search', { query: 'a' })).toContain('这台连接器要重新连接');

  const again = await c.connect('gm');
  expect(again.status).toBe(200);
  const url = new URL(again.body.url as string);
  expect(url.searchParams.get('client_id')).toBe('byo-client');
  expect(url.searchParams.get('prompt')).toBe('consent');
  expect([...(url.searchParams.get('scope') ?? '').split(' ')].sort()).toEqual(['cal.read', 'mail.read', 'mail.send']);

  await c.grant(again.body.url as string);
  expect((await c.server('gm'))?.state).toBe('on');
  const fresh = stored(s, 'gm').tokens?.access_token;
  expect(fresh).toBeTruthy();
  expect(fresh).not.toBe(old);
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
  expect(await c.row('g')).toMatchObject({ state: 'available', blurb: '日历' });
});

it('组那一行没填 client_id（组里还没有连着的）是参数无效；组里的一家不单独连', async () => {
  const s = await setup(); const c = await boot(s);
  expect(await c.connect('g')).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.connect('g', { values: { client_secret: 'only-secret' } })).toMatchObject({ status: 400, body: { error: '参数无效' } });
  expect(await c.connect('gm', { values: { client_id: 'byo-client' } })).toMatchObject({ status: 404, body: { error: '没有这个服务' } });
  expect(s.items.size).toBe(0);
});

it('组里一家连不上：行上写连不上哪台，不说「没实现授权元数据」', async () => {
  const s = await setup();
  const gone = await startFakeOauthMcp(); const dead = new URL(gone.ownUrl('cal')); await gone.close();
  (s.catalog.find((e) => e.id === 'cal') as OAuthEntry).url = dead.href;
  const c = await boot(s);
  const r = await c.connect('g', { values: { client_id: 'byo-client', client_secret: 'byo-secret' } });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(new RegExp(`^无法连接 ${dead.host.replace('.', '\\.')}（ECONNREFUSED）$`));
  expect((await c.row('g'))?.why).toBe(r.body.error);
});

it('自备客户端：只填 client_id（没有密钥）也能连；填了不认识的 client_id，授权页拒绝', async () => {
  const s = await setup(); const c = await boot(s);
  const r = await c.connect('xx', { values: { client_id: 'byo-client' } });
  expect(r.status).toBe(200);
  const url = new URL(r.body.url as string);
  expect(url.searchParams.get('scope')).toBe('read.a write.b offline.access');
  expect(url.searchParams.has('access_type')).toBe(false);
  expect((await c.grant(r.body.url as string)).raw).toContain('乙推 已连接');
  expect(JSON.parse(s.items.get('mcp-xx') as string).client).toMatchObject({ client_id: 'byo-client' });
  expect(JSON.parse(s.items.get('mcp-xx') as string).client.client_secret).toBeUndefined();

  const s2 = await setup(); const c2 = await boot(s2);
  const bad = await c2.connect('xx', { values: { client_id: 'someone-else' } });
  const hop = await fetch(bad.body.url as string, { redirect: 'manual' });
  expect(hop.status).toBe(400);
  expect((await c2.row('xx'))?.state).toBe('pending');
});

it('自备客户端（没有组）的那家：没填客户端是参数无效；授权被收回后重连不用再填；移除时钥匙串里那条也删掉', async () => {
  const s = await setup(); const c = await boot(s);
  expect(await c.connect('xx')).toMatchObject({ status: 400, body: { error: '参数无效' } });
  const first = await c.connect('xx', { values: { client_id: 'byo-client' } });
  await c.grant(first.body.url as string);
  const old = stored(s, 'xx').tokens?.access_token;

  s.oauth.revoke();
  await c.run('mcp__xx__search', { query: 'a' });
  const again = await c.connect('xx');
  expect(new URL(again.body.url as string).searchParams.get('client_id')).toBe('byo-client');
  await c.grant(again.body.url as string);
  expect(stored(s, 'xx').tokens?.access_token).not.toBe(old);

  expect((await c.req('DELETE', '/xx')).status).toBe(200);
  expect(s.items.has('mcp-xx')).toBe(false);
  expect(s.file()).not.toContain('xx');
  expect((await c.row('xx'))?.state).toBe('available');
});

it('从元.app 点整组连接：回调成功后把元叫回前台', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.secret = SECRET;
  const r = await c.connect('g', { values: { client_id: 'byo-client', client_secret: SECRET }, app: true });
  await c.grant(r.body.url as string);
  expect(c.fronts()).toBe(1);
});

it('真目录的静态检查：id 唯一且合规；每家恰好是三种之一；自备客户端的格子只有 client_id / client_secret；去哪拿的链接是 https', () => {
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
      expect(e.client.link.url, e.id).toMatch(/^https:\/\//);
    }
    if ('fields' in e) {
      for (const f of e.fields) expect(f.id && f.label, e.id).toBeTruthy();
      if (e.link) expect(e.link.url, e.id).toMatch(/^https:\/\//);
    }
  }
  const google = CATALOG.filter((e): e is OAuthEntry => 'url' in e && e.client?.group?.id === 'google');
  expect(google.map((g) => g.id)).toEqual(['gmail', 'google-calendar', 'google-drive', 'google-docs']);
  for (const g of google) expect(g.client?.params).toEqual({ access_type: 'offline', prompt: 'consent' });
});
