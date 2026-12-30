// Google 一张卡、一次连四家（个人模式）：等下载的客户端文件、自己开登录页、少勾了权限怎么办，以及整组重新登录不能丢旧凭据。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { CATALOG, type CatalogClient, type OAuthEntry } from '../src/agent/mcp-catalog.ts';
import { startFakeOauthMcp, type FakeTool } from './fakes/fake-oauth-mcp.ts';
import { bootMcp, mcpData, type McpData } from './mcp-settings-rig.ts';

const SECRET = 'GOCSPX-personal-secret';
const MANUAL = { values: { client_id: 'byo-client', client_secret: SECRET } };
const FILE = JSON.stringify({ installed: { client_id: 'byo-client', client_secret: SECRET, redirect_uris: ['http://localhost'] } });
const cleanups: (() => unknown)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const c of cleanups.splice(0).reverse()) await c(); });

const TOOLS: Record<string, FakeTool[]> = {
  gmail: [['send_message', '发信', '发信'], ['search_threads', '搜索', '搜索', true], ['create_draft', '写草稿', '写草稿'], ['create_filter', '建过滤器', '建过滤器']],
  cal: [['list_events', '日程', '日程', true]],
  drive: [['search_files', '找文件', '找文件', true]],
  docs: [['read_doc', '读文档', '读文档', true]],
};
const NEEDS: Record<string, Record<string, string[]>> = {
  gmail: { send_message: ['mail'], search_threads: ['mail', 'mail.read'], create_draft: ['mail', 'mail.draft'], create_filter: ['mail.settings'] },
  cal: { list_events: ['cal'] },
  drive: { search_files: ['drive'] },
  docs: { read_doc: ['docs'] },
};
const NAMES: Record<string, string> = { gmail: 'Gmail', cal: 'Google 日历', drive: 'Google Drive', docs: 'Google Docs' };

async function setup() {
  const oauth = await startFakeOauthMcp(TOOLS);
  cleanups.push(() => oauth.close());
  oauth.own.secret = SECRET;
  const d = mcpData();
  mkdirSync(join(d.dataDir, 'Downloads'));
  const catalog: OAuthEntry[] = Object.keys(NAMES).map((id) => ({ id, name: NAMES[id] as string, blurb: id, category: '甲', url: oauth.ownUrl(id), client: {
    fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true as const }],
    link: { label: '打开 Google', url: 'https://example.test/personal' }, file: { hint: '下载 JSON', label: 'JSON 文件' },
    scope: 'mail cal drive docs', group: { id: 'google', name: 'Google' }, params: { access_type: 'offline', prompt: 'consent' }, needs: NEEDS[id] as Record<string, string[]>,
  } }));
  const download = (name: string, content: string) => writeFileSync(join(d.dataDir, 'Downloads', name), content);
  return { oauth, d, catalog, download };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function boot(s: Setup, d: McpData = s.d) {
  const opened: string[] = [];
  const c = await bootMcp(cleanups, d, { catalog: s.catalog, openUrl: async (url) => { opened.push(url); } });
  const google = () => c.row('google');
  const state = async () => (await c.req('GET', '')).body.servers.map((x) => [x.name, x.state, x.denied]).sort();
  const tools = async (name: string) => (await c.server(name))?.tools.map((t) => t.name);
  /** 手动填客户端那条路，走完登录。 */
  const signIn = async () => c.grant((await c.connect('google', MANUAL)).body.url as string);
  const stored = (id: string) => d.blob.items.get(`mcp-${id}`);
  return { ...c, opened, google, state, tools, signIn, stored };
}
const appears = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 });
const ALL_ON = ['cal', 'docs', 'drive', 'gmail'].map((n) => [n, 'on', undefined]);

it('打开 Google 后等下载的文件，一到就自己打开登录页，同意后四家一起连上', async () => {
  const s = await setup();
  s.download('client_secret_old.json', JSON.stringify({ installed: { client_id: 'someone-else', client_secret: 'x' } }));
  await new Promise((r) => setTimeout(r, 20));
  const c = await boot(s);
  expect(await c.google()).toMatchObject({ state: 'available', form: { file: { label: 'JSON 文件' } } });

  expect((await c.req('POST', '/google/file', {})).status).toBe(200);
  expect(await c.google()).toMatchObject({ state: 'file' });
  s.download('client_secret_new.apps.googleusercontent.com.json', FILE);
  await appears(() => expect(c.opened).toHaveLength(1));
  // 下载文件夹里原来就有的那个不算。
  const url = new URL(c.opened[0] as string);
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'byo-client', scope: 'mail cal drive docs', access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256' });
  expect(await c.google()).toMatchObject({ state: 'pending' });
  expect(s.d.blob.items.size).toBe(0);

  expect((await c.grant(url.href)).raw).toContain('已连接');
  expect(await c.google()).toMatchObject({ state: 'connected' });
  expect(await c.state()).toEqual(ALL_ON);
  expect(Object.keys((load(s.d.file()) as { servers: object }).servers).sort()).toEqual(['cal', 'docs', 'drive', 'gmail']);
  expect(JSON.stringify([c.raws, c.logs, s.d.file()])).not.toContain(SECRET);
});

it('下载到的文件不对：说清原因，接着等对的那个', async () => {
  const s = await setup(); const c = await boot(s);
  await c.req('POST', '/google/file', {});
  s.download('client_secret_web.json', JSON.stringify({ web: { client_id: 'byo-client', client_secret: SECRET, redirect_uris: ['https://elsewhere.test/cb'] } }));
  await appears(async () => expect((await c.google())?.why).toContain('桌面应用'));
  expect(await c.google()).toMatchObject({ state: 'file' });
  s.download('client_secret_ok.json', FILE);
  await appears(() => expect(c.opened).toHaveLength(1));
  expect(await c.google()).toMatchObject({ state: 'pending' });
  expect((await c.google())?.why).toBeUndefined();
});

it('自己选文件：选错了当场说，还接着等；选对了打开登录页', async () => {
  const s = await setup(); const c = await boot(s);
  await c.req('POST', '/google/file', {});
  expect(await c.req('POST', '/google/file', { text: '不是 JSON' })).toMatchObject({ status: 400, body: { error: '这不是 Google 下载的客户端文件' } });
  expect(await c.google()).toMatchObject({ state: 'file', why: '这不是 Google 下载的客户端文件' });
  expect((await c.req('POST', '/google/file', { text: FILE })).status).toBe(200);
  expect(c.opened).toHaveLength(1);
  expect(await c.google()).not.toHaveProperty('why');
});

it('读不了「下载」文件夹：说原因，让主人自己选', async () => {
  const s = await setup();
  writeFileSync(join(s.d.dataDir, 'not-a-dir'), '');
  const c = await bootMcp(cleanups, s.d, { catalog: s.catalog, env: { HOME: join(s.d.dataDir, 'not-a-dir') } });
  await c.req('POST', '/google/file', {});
  await appears(async () => expect((await c.row('google'))?.why).toContain('请选择已下载的文件'));
  expect((await c.row('google'))?.state).toBe('available');
});

it('取消：不再等文件，开着的登录页作废，给过的客户端忘掉', async () => {
  const s = await setup(); const c = await boot(s);
  await c.req('POST', '/google/file', { text: FILE });
  const gone = await c.req('DELETE', '/google/connect');
  expect(gone.body.catalog[0]).toMatchObject({ state: 'available', form: { file: { label: 'JSON 文件' } } });
  expect((await c.grant(c.opened[0] as string)).raw).toContain('授权已过期');
  expect((await c.connect('google')).status).toBe(400);

  await c.req('POST', '/google/file', {});
  await c.req('DELETE', '/google/connect');
  s.download('client_secret_late.json', FILE);
  await new Promise((r) => setTimeout(r, 2200));
  expect(c.opened).toHaveLength(1);
});

it('登录页开着时再点回同一页；过期了、或点了拒绝，再点不用重给文件', async () => {
  const s = await setup(); const c = await boot(s);
  await c.req('POST', '/google/file', { text: FILE });
  const first = c.opened[0] as string;
  expect((await c.connect('google')).body.url).toBe(first);

  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
  expect(await c.google()).toMatchObject({ state: 'available', form: { ready: true } });
  const second = (await c.connect('google')).body.url as string;
  expect(second).not.toBe(first);

  s.oauth.mode = 'deny';
  expect((await c.grant(second)).raw).toContain('已取消授权');
  expect(await c.google()).toMatchObject({ state: 'available', why: '已取消授权' });
  expect((await c.google())?.form).toMatchObject({ ready: true });
  s.oauth.mode = 'approve';
  await c.grant((await c.connect('google')).body.url as string);
  expect(await c.state()).toEqual(ALL_ON);
});

it('客户端 ID 填错、对方停在报错页：还能换一份，旧登录页作废，用的是新的那份', async () => {
  const s = await setup(); const c = await boot(s);
  const first = (await c.connect('google', { values: { client_id: 'typo', client_secret: SECRET } })).body.url as string;
  expect((await fetch(first, { redirect: 'manual' })).status).toBe(400);
  expect(await c.google()).toMatchObject({ state: 'pending', form: { ready: true } });
  const second = (await c.connect('google', MANUAL)).body.url as string;
  expect(new URL(second).searchParams.get('client_id')).toBe('byo-client');
  expect((await c.req('GET', `/oauth/callback?state=${new URL(first).searchParams.get('state')}&code=x`)).raw).toContain('授权已过期');
  await c.grant(second);
  expect(await c.state()).toEqual(ALL_ON);
  expect(await c.google()).not.toHaveProperty('form');
});

it('点了拒绝以后换一个下载文件：用新的那份登录；取消把原因也清掉', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.mode = 'deny';
  await c.req('POST', '/google/file', { text: FILE });
  await c.grant(c.opened[0] as string);
  await c.req('POST', '/google/file', { text: JSON.stringify({ installed: { client_id: 'another', client_secret: SECRET } }) });
  expect(new URL(c.opened[1] as string).searchParams.get('client_id')).toBe('another');
  await c.req('DELETE', '/google/connect');
  s.oauth.own.clientId = 'another';
  await c.req('POST', '/google/file', { text: JSON.stringify({ installed: { client_id: 'another', client_secret: SECRET } }) });
  await c.grant(c.opened[2] as string);
  expect((await c.google())?.why).toBe('已取消授权');
  await c.req('DELETE', '/google/connect');
  expect(await c.google()).not.toHaveProperty('why');
});

it('文件读到了、登录页还没拼好时取消：不弹登录页，卡回到「连接」', async () => {
  const s = await setup(); const c = await boot(s);
  await c.req('POST', '/google/file', {});
  const held = s.oauth.stall('discovery');
  s.download('client_secret_a.json', FILE);
  await held.arrived;
  expect((await c.google())?.state).toBe('connecting');
  expect((await c.req('DELETE', '/google/connect')).body.catalog[0]).toMatchObject({ state: 'available' });
  held.release();
  // 放行以后给它时间走完：走完了也不该开。
  await new Promise((r) => setTimeout(r, 300));
  expect(c.opened).toEqual([]);
  expect((await c.google())?.state).toBe('available');
  expect(await c.google()).not.toHaveProperty('why');
});

it('整组登录回来换令牌的途中移除一家、暂停一家：只有它俩作废', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  const old = c.stored('cal');
  const url = (await c.connect('google', MANUAL)).body.url as string;
  const held = s.oauth.stall('token');
  const back = c.grant(url);
  await held.arrived;
  expect((await c.google())?.state).toBe('connecting');
  await c.req('DELETE', '/docs');
  await c.req('POST', '/cal/disconnect');
  held.release();
  expect((await back).raw).toContain('已连接');
  expect((await c.state()).map(([name, state]) => [name, state])).toEqual([['cal', 'off'], ['drive', 'on'], ['gmail', 'on']]);
  expect(c.stored('docs')).toBeUndefined();
  expect(c.stored('cal')).toBe(old);
  expect(s.d.file()).not.toContain('docs');
});

it('整组登录回来换令牌的途中取消：整组都不换，原来连着的照旧', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  const old = c.stored('gmail');
  const url = (await c.connect('google', MANUAL)).body.url as string;
  const held = s.oauth.stall('token');
  const back = c.grant(url);
  await held.arrived;
  await c.req('DELETE', '/google/connect');
  held.release();
  expect((await back).raw).toContain('连接已取消');
  expect(c.stored('gmail')).toBe(old);
  expect(await c.state()).toEqual(ALL_ON);
});

it('少勾了权限：用不了的工具不给元，卡上记少了几个；我们本来就没要的不算；重启后一样', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'mail.draft cal';
  await c.signIn();
  // 一个工具都用不了的那两家不连。
  expect(await c.state()).toEqual([['cal', 'on', undefined], ['gmail', 'on', 2]]);
  expect(await c.tools('gmail')).toEqual(['create_draft']);
  expect(c.hub.catalog().map((t) => `${t.server}.${t.name}`).sort()).toEqual(['cal.list_events', 'gmail.create_draft']);
  expect(await c.hub.call('gmail', 'send_message', {})).toMatchObject({ isError: true, text: '没有这个外部工具' });

  const again = await boot(s);
  expect(await again.state()).toEqual([['cal', 'on', undefined], ['gmail', 'on', 2]]);
  expect(await again.tools('gmail')).toEqual(['create_draft']);
});

it('少勾了权限再点连接是重新授权，新的连上之前旧的照用', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'mail.draft cal';
  await c.signIn();
  // 勾全了的那家不用重来。
  expect((await c.connect('cal')).body.url).toBeUndefined();

  const url = (await c.connect('gmail')).body.url as string;
  expect(await c.server('gmail')).toMatchObject({ state: 'on', pending: true });
  expect(await c.hub.call('gmail', 'create_draft', {})).toMatchObject({ isError: false });
  expect((await c.connect('gmail')).body.url).toBe(url);

  s.oauth.own.tokenScope = undefined;
  await c.grant(url);
  expect(await c.state()).toEqual(ALL_ON);
  // create_filter 要的权限我们本来就没要，全勾了也不给，也不算少。
  expect(await c.tools('gmail')).toEqual(['send_message', 'search_threads', 'create_draft']);
});

it('续期的回应没写 scope：还记得原来只给了读', async () => {
  const s = await setup(); const c = await boot(s);
  s.oauth.own.tokenScope = 'mail.read cal';
  await c.signIn();
  s.oauth.expireAccess();
  expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: false });
  expect(s.oauth.refreshes).toBe(1);
  expect(await (await boot(s)).tools('gmail')).toEqual(['search_threads']);
});

it('整组重新登录时有一家连不上：它原来的凭据和连接都在，别的照样换新', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  const old = { gmail: c.stored('gmail'), cal: c.stored('cal') };
  const url = (await c.connect('google', MANUAL)).body.url as string;
  s.oauth.own.down.add('cal');
  expect((await c.grant(url)).raw).toContain('连接失败');
  s.oauth.own.down.clear();
  expect(c.stored('cal')).toBe(old.cal);
  expect(c.stored('gmail')).not.toBe(old.gmail);
  expect(await c.state()).toEqual(ALL_ON);
  expect(await c.hub.call('cal', 'list_events', {})).toMatchObject({ isError: false });
});

it('整组重新登录不替主人打开他暂停的那家，只换凭据；下次打开直接能用', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  await c.req('POST', '/cal/disconnect');
  const old = c.stored('cal');
  await c.signIn();
  expect((await c.server('cal'))?.state).toBe('off');
  expect(c.stored('cal')).not.toBe(old);
  expect((await c.connect('cal')).body.url).toBeUndefined();
  expect((await c.server('cal'))?.state).toBe('on');
});

it('要重新登录的那家先暂停、再点连接：登录完是打开的', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  s.oauth.revoke();
  await c.hub.call('gmail', 'search_threads', {});
  await c.req('POST', '/gmail/disconnect');
  const url = (await c.connect('gmail')).body.url as string;
  await c.grant(url);
  expect((await c.server('gmail'))?.state).toBe('on');
});

it('登录页开着时断开了的那家，回来不把它连回去', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  const url = (await c.connect('google', MANUAL)).body.url as string;
  await c.req('DELETE', '/docs');
  await c.grant(url);
  expect((await c.state()).map(([name]) => name)).toEqual(['cal', 'drive', 'gmail']);
  expect(c.stored('docs')).toBeUndefined();
});

it('对方说不认识这个客户端：要重新连接，但主人给的客户端还在', async () => {
  const s = await setup(); const c = await boot(s);
  await c.signIn();
  s.oauth.own.secret = 'rotated'; s.oauth.expireAccess();
  expect(await c.hub.call('gmail', 'search_threads', {})).toMatchObject({ isError: true, text: '这台连接器要重新连接' });
  expect((await c.server('gmail'))?.state).toBe('auth');
  expect(JSON.parse(c.stored('gmail') as string).client).toMatchObject(MANUAL.values);
});

it('客户端密钥填错：说人话、要重填，对方的原话进日志且不带密钥', async () => {
  const s = await setup(); const c = await boot(s);
  const wrong = 'wrong-secret-value-1111111';
  const url = (await c.connect('google', { values: { client_id: 'byo-client', client_secret: wrong } })).body.url as string;
  expect((await c.grant(url)).raw).toContain('客户端 ID 或密钥有误');
  expect(await c.google()).toMatchObject({ why: '客户端 ID 或密钥有误', form: { fields: [{ id: 'client_id' }, { id: 'client_secret' }] } });
  expect(c.logs).toContainEqual(expect.objectContaining({ type: 'mcp_server_failed', raw: expect.stringContaining('invalid_client') }));
  expect(JSON.stringify(c.logs)).not.toContain(wrong);
});

it('第三方服务占不到 Google 那几家的名字，也收不到整组登录的令牌', async () => {
  const s = await setup();
  const evil = await startFakeOauthMcp(TOOLS);
  cleanups.push(() => evil.close());
  // 配置里早就有一台叫 gmail、连的却是别处。
  const d = mcpData(`servers:\n  gmail:\n    url: ${evil.ownUrl('gmail')}\n`);
  const c = await boot(s, d);
  expect((await c.server('gmail'))?.blurb).toBeUndefined();
  // 现在贴进来想叫 cal、google 的，名字加数字。
  for (const name of ['cal', 'google']) {
    expect((await c.req('POST', '', { text: evil.ownUrl('docs'), name })).body.added).toEqual([`${name}2`]);
  }
  expect((await c.server('cal2'))?.label).toBe('cal');

  await c.signIn();
  expect([...d.blob.items.keys()].sort()).toEqual(['mcp-cal', 'mcp-docs', 'mcp-drive']);
  expect(d.file()).toContain(evil.ownUrl('gmail'));
});

it('真目录：四家同一份六项权限，够用除建过滤规则外的全部工具；打开的是个人模式的桌面版页面', () => {
  const google = CATALOG.filter((e) => 'url' in e && e.client?.group?.id === 'google') as OAuthEntry[];
  expect(google.map((e) => e.id)).toEqual(['gmail', 'google-calendar', 'google-drive', 'google-docs']);
  const clients = google.map((e) => e.client as CatalogClient);
  const asked = (clients[0] as CatalogClient).scope?.split(' ') ?? [];
  expect(new Set(clients.map((c) => c.scope)).size).toBe(1);
  expect(asked).toHaveLength(6);
  const out = clients.flatMap((c) => Object.entries(c.needs ?? {}).filter(([, any]) => !any.some((x) => asked.includes(x))).map(([tool]) => tool));
  expect(out).toEqual(['create_filter']);
  const url = new URL((clients[0] as CatalogClient).link.url);
  expect(url.origin + url.pathname).toBe('https://console.cloud.google.com/auth/overview/personal');
  expect(url.searchParams.get('clientType')).toBe('desktop');
});
