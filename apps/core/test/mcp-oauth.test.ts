import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { CATALOG as ALL, type OAuthEntry } from '../src/agent/mcp-catalog.ts';
import { memoryFixture } from './memory-fixture.ts';
import { startFakeOauthMcp } from './fakes/fake-oauth-mcp.ts';
import { bootMcp, HEADER, mcpData, memoryBlob, type McpData } from './mcp-settings-rig.ts';

// 这份只测点一下就网页登录的那几家，不含要先填客户端的。
const CATALOG = ALL.filter((e): e is OAuthEntry => 'url' in e && !e.client);

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); vi.useRealTimers(); });

async function setup() {
  const fake = await startFakeOauthMcp();
  cleanups.push(() => fake.close());
  return { ...mcpData(), fake };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const boot = (s: Setup, d: McpData = s) => bootMcp(cleanups, d, { catalog: CATALOG.map((e) => ({ ...e, url: s.fake.url(e.id) })) });
type Boot = Awaited<ReturnType<typeof boot>>;

async function connected(c: Boot, id = 'notion') {
  const { body } = await c.connect(id);
  expect(body.url).toBeTruthy();
  const page = await c.grant(body.url as string);
  expect(page.raw).toContain(`${CATALOG.find((e) => e.id === id)?.name} 已连接`);
}

it('目录：没连过的都是「可用」，不带地址', async () => {
  const s = await setup(); const c = await boot(s);
  const { body, raw } = await c.req('GET', '');
  expect(body.catalog.map((e) => e.id)).toEqual(CATALOG.map((e) => e.id));
  expect(body.catalog.every((e) => e.state === 'available')).toBe(true);
  expect(body.servers).toEqual([]);
  expect(raw).not.toContain('"url"');
  expect(raw).not.toContain(s.fake.url('notion'));
});

it('点连接：给登录页地址、行变等待登录；同意后回调页说「已连接」，工具能用，文件、接口和日志里没有令牌', async () => {
  const s = await setup(); const c = await boot(s);
  const { body } = await c.connect('notion');
  expect(body.url).toContain('/authorize');
  expect(body.catalog.find((e) => e.id === 'notion')?.state).toBe('pending');
  expect(body.servers).toEqual([]);

  const page = await c.grant(body.url as string);
  expect(page.status).toBe(200);
  expect(page.raw).toContain('Notion 已连接');
  expect((await c.row('notion'))?.state).toBe('connected');
  const srv = await c.server('notion');
  expect(srv).toMatchObject({ name: 'notion', label: 'Notion', state: 'on' });
  expect(srv?.tools.map((t) => t.name).sort()).toEqual(['create_page', 'search']);
  expect(c.events).toContain('settings.changed');
  expect(await c.run('mcp__notion__search', { query: '周报' })).toContain('找到 3 条：周报');

  expect(s.file()).toContain('oauth: true');
  expect(s.file()).not.toMatch(/token|client_id|client-1|Bearer/i);
  expect(s.fake.issued.length).toBeGreaterThan(0);
  for (const secret of s.fake.issued) expect(JSON.stringify([s.file(), c.logs, c.raws])).not.toContain(secret);
  expect(s.blob.items.has('mcp-notion')).toBe(true);
});

it('登录页开着时再点连接回同一页；取消以后那一页作废', async () => {
  const s = await setup(); const c = await boot(s);
  const url = (await c.connect('notion')).body.url as string;
  expect((await c.connect('notion')).body.url).toBe(url);
  expect((await c.req('DELETE', '/notion/connect')).body.catalog.find((e) => e.id === 'notion')?.state).toBe('available');
  expect((await c.grant(url)).raw).toContain('授权已过期');
  expect(await c.server('notion')).toBeUndefined();
  expect(s.blob.items.has('mcp-notion')).toBe(false);
});

it('对方的登记接口挂了：说得出是哪里不行，对方的原话进日志', async () => {
  const app = new Hono(); let base = '';
  app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json({ resource: `${base}/mcp`, authorization_servers: [base] }));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json({ issuer: base, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t`, registration_endpoint: `${base}/r`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] }));
  app.post('/r', (c) => c.text('temporarily down', 503));
  app.all('/mcp', (c) => c.body(null, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }));
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => new Promise((r) => srv.close(r))); });
  base = `http://127.0.0.1:${port}`;

  const s = await setup(); const c = await boot(s);
  const r = await c.req('POST', '', { text: `${base}/mcp` });
  expect(r.status).toBe(400);
  expect(r.body.error).toBe('对方服务出错（HTTP 503）');
  expect(c.logs).toContainEqual(expect.objectContaining({ type: 'mcp_server_failed', raw: expect.stringContaining('temporarily down') }));
  expect(s.blob.items.size).toBe(0);
});

it.each([[502, '对方服务出错（HTTP 502）'], [404, '地址无效（HTTP 404）']] as const)('贴的地址回 %i 和一页网页：主人只看到状态，网页原文进日志', async (status, said) => {
  const app = new Hono();
  app.all('*', (c) => c.html('<html><body>nginx-broke</body></html>', status));
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => new Promise((r) => srv.close(r))); });

  const s = await setup(); const c = await boot(s);
  const r = await c.req('POST', '', { text: `http://127.0.0.1:${port}/mcp` });
  expect(r).toMatchObject({ status: 400, body: { error: said } });
  expect(r.raw).not.toContain('nginx-broke');
  expect(c.logs).toContainEqual(expect.objectContaining({ type: 'mcp_server_failed', raw: expect.stringContaining('nginx-broke') }));
});

it('登录回来换令牌时对方出错：回调页和目录那行只说状态', async () => {
  const s = await setup(); const c = await boot(s);
  const url = (await c.connect('notion')).body.url as string;
  s.fake.broken.token = true;
  const page = await c.grant(url);
  expect(page.raw).toContain('对方服务出错（HTTP 502）');
  expect(page.raw).not.toContain('nginx-broke');
  expect((await c.row('notion'))?.why).toBe('对方服务出错（HTTP 502）');
  expect(c.logs).toContainEqual(expect.objectContaining({ type: 'mcp_server_failed', raw: expect.stringContaining('nginx-broke') }));
});

it.each([
  ['断开', 'POST', '/notion/disconnect', ['off']],
  ['移除', 'DELETE', '/notion', []],
] as const)('重新登录回来换令牌的途中%s：不连回来，新令牌不写进钥匙串', async (_, method, path, states) => {
  const s = await setup(); const c = await boot(s);
  await connected(c);
  s.fake.revoke();
  await c.run('mcp__notion__search', { query: 'a' });
  const old = s.blob.items.get('mcp-notion');
  const url = (await c.connect('notion')).body.url as string;
  const held = s.fake.stall('token');
  const back = c.grant(url);
  await held.arrived;
  expect((await c.row('notion'))?.state).toBe('connecting');
  await c.req(method, path);
  held.release();
  expect((await back).raw).toContain('连接已取消');
  expect((await c.req('GET', '')).body.servers.map((x) => x.state)).toEqual(states);
  // 断开的留着原来那份凭据，移除的一份都不剩。
  expect(s.blob.items.get('mcp-notion')).toBe(states.length ? old : undefined);
  expect(s.file().includes('notion')).toBe(states.length > 0);
  expect(await c.row('notion')).not.toHaveProperty('why');
});

it('第一次登录回来换令牌的途中取消：不加上，钥匙串和 mcp.yaml 里都没有', async () => {
  const s = await setup(); const c = await boot(s);
  const url = (await c.connect('notion')).body.url as string;
  const held = s.fake.stall('token');
  const back = c.grant(url);
  await held.arrived;
  await c.req('DELETE', '/notion/connect');
  held.release();
  expect((await back).raw).toContain('连接已取消');
  expect(await c.server('notion')).toBeUndefined();
  expect(s.blob.items.size).toBe(0);
  expect(s.file()).not.toContain('notion');
});

it('登录页十分钟过期：通知看板，卡回到「连接」或「需要登录」，不算出错', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(c, 'linear');
  s.fake.revoke();
  await c.run('mcp__linear__search', { query: 'a' });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  for (const [id, before] of [['notion', 'available'], ['linear', 'auth']] as const) {
    await c.connect(id);
    // 已经加上、要重新登录的那家，登录页开着时目录行也是等待登录。
    expect((await c.row(id))?.state).toBe('pending');
    const told = c.changes();
    vi.advanceTimersByTime(10 * 60_000);
    expect(c.changes()).toBe(told + 1);
    expect((await c.row(id))?.state).toBe(before);
    expect(await c.row(id)).not.toHaveProperty('why');
  }
});

it('移除：钥匙串里那条没了，目录里回到「可用」', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(c);
  expect((await c.req('DELETE', '/notion')).status).toBe(200);
  expect(s.blob.items.has('mcp-notion')).toBe(false);
  expect((await c.row('notion'))?.state).toBe('available');
  expect(await c.server('notion')).toBeUndefined();
});

it('access token 过期：工具照样能用，悄悄续期，状态还是「on」', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(c);
  s.fake.expireAccess();
  expect(await c.run('mcp__notion__search', { query: 'a' })).toContain('找到 3 条：a');
  expect(s.fake.refreshes).toBe(1);
  expect((await c.server('notion'))?.state).toBe('on');
});

it('授权被收回：调用时说要重新连接，状态变 auth 并通知看板；重新登录后回到 on', async () => {
  const s = await setup(); const c = await boot(s);
  await connected(c);
  const before = c.changes();
  s.fake.revoke();
  expect(await c.run('mcp__notion__search', { query: 'a' })).toContain('这台连接器要重新连接');
  expect((await c.server('notion'))?.state).toBe('auth');
  expect((await c.row('notion'))?.state).toBe('auth');
  expect(c.changes()).toBe(before + 1);

  const again = await c.connect('notion');
  expect(again.body.url).toBeTruthy();
  expect((await c.grant(again.body.url as string)).raw).toContain('Notion 已连接');
  expect((await c.server('notion'))?.state).toBe('on');
  expect(await c.run('mcp__notion__search', { query: 'b' })).toContain('找到 3 条：b');
});

it('重启：钥匙串还在就直接是 on，不再登录；钥匙串空了是 auth，也不去敲服务', async () => {
  const s = await setup(); const first = await boot(s);
  await connected(first);
  await first.hub.close();

  const second = await boot(s);
  expect((await second.server('notion'))?.state).toBe('on');
  expect(await second.run('mcp__notion__search', { query: 'x' })).toContain('找到 3 条：x');
  await second.hub.close();

  const requests = s.fake.requests;
  const third = await boot(s, { ...s, blob: memoryBlob() });
  expect((await third.server('notion'))?.state).toBe('auth');
  expect(s.fake.requests).toBe(requests);
});

it('登录页上点了拒绝：回调页说连接失败，那一家写着「已取消授权」；再点连接就清掉', async () => {
  const s = await setup(); const c = await boot(s);
  s.fake.mode = 'deny';
  const { body } = await c.connect('linear');
  const page = await c.grant(body.url as string);
  expect(page.raw).toContain('Linear 连接失败');
  expect(page.raw).toContain('已取消授权');
  expect(await c.row('linear')).toMatchObject({ state: 'available', why: '已取消授权' });
  expect(await c.server('linear')).toBeUndefined();

  const row = (await c.connect('linear')).body.catalog.find((e) => e.id === 'linear');
  expect(row?.why).toBeUndefined();
  expect(row?.state).toBe('pending');
});

it('回调里的 state 不认识或用过了：说授权过期，什么都不变', async () => {
  const s = await setup(); const c = await boot(s);
  const { body } = await c.connect('notion');
  await c.grant(body.url as string);
  const before = (await c.req('GET', '')).raw;
  const used = new URL(body.url as string).searchParams.get('state') as string;
  for (const state of ['nope', used]) {
    const page = await c.req('GET', `/oauth/callback?state=${state}&code=abc`);
    expect(page.raw, state).toContain('授权已过期');
  }
  expect((await c.req('GET', '')).raw).toBe(before);
});

it('回调页：原因里的标签被转义；只有连上了的那一页才自己关', async () => {
  const s = await setup(); const c = await boot(s);
  const sentry = (await c.connect('sentry')).body.url as string;
  const state = new URL(sentry).searchParams.get('state') as string;
  const evil = await c.req('GET', `/oauth/callback?state=${state}&error=${encodeURIComponent('<script>alert(1)</script>')}`);
  expect(evil.raw).toContain('连接失败');
  expect(evil.raw).toContain('&lt;script&gt;alert(1)');
  expect(evil.raw).not.toContain('<script>');
  expect(evil.raw).not.toContain('window.close');

  const ok = await c.grant((await c.connect('notion')).body.url as string);
  expect(ok.raw).toContain('window.close');
});

it('从元.app 点的：连上了才把元叫回前台；网页里点的、没连上的都不叫', async () => {
  const s = await setup(); const c = await boot(s);
  await c.grant((await c.connect('notion')).body.url as string);
  expect(c.fronts()).toBe(0);
  await c.grant((await c.connect('linear', { app: true })).body.url as string);
  expect(c.fronts()).toBe(1);
  s.fake.mode = 'deny';
  await c.grant((await c.connect('sentry', { app: true })).body.url as string);
  expect(c.fronts()).toBe(1);
  s.fake.mode = 'approve';
  const added = await c.req('POST', '', { text: s.fake.url('wiki'), name: 'wiki', app: true });
  await c.grant(added.body.url as string);
  expect(c.fronts()).toBe(2);
});

it('点连接一个不存在的服务：404', async () => {
  const s = await setup(); const c = await boot(s);
  expect((await c.connect('nope')).status).toBe(404);
  expect(s.file()).toBe(HEADER);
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
