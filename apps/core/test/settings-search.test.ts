import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it } from 'vitest';
import type { CoreEvent, SearchResponse } from '@yuan/shared';
import { NoSearchKey, searchWeb } from '../src/agent/hands/search.ts';
import { mountSearch } from '../src/settings/search.ts';
import { fakeKeychain, testConfig, testLive } from './helpers.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

const GOOD = 'sk-good-123';
const BAD = 'sk-bad-456';

/** 假搜索平台：认 GOOD；不认时 Brave 回 422、Tavily 回 401。 */
async function rig() {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const brave = req.url?.startsWith('/res/v1/web/search') ?? false;
    const key = brave ? String(req.headers['x-subscription-token']) : String(req.headers.authorization).replace('Bearer ', '');
    seen.push(key);
    if (key !== GOOD) { res.writeHead(brave ? 422 : 401).end('{}'); return; }
    const hit = { title: '标题', url: 'https://example.test/a' };
    res.end(JSON.stringify(brave ? { web: { results: [hit] } } : { results: [hit] }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const close = () => { if (server.listening) { server.closeAllConnections(); server.close(); } };
  cleanup.push(close);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-search-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  for (const id of ['brave', 'tavily'] as const) config.search[id] = { base_url: url, key: { source: 'keychain', service: 'yuan', account: `${id}-key` } };
  const { items: keychain, runSecurity } = fakeKeychain(); const events: CoreEvent[] = [];
  const app = new Hono(); mountSearch(app, { dataDir, live: testLive(config), env: {}, runSecurity, emit: (e) => events.push(e) });
  const call = async (method: string, id = '', body?: unknown) => {
    const r = await app.request(`/api/settings/search${id && `/${id}`}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: r.status, text: await r.text() };
  };
  const states = async () => (JSON.parse((await call('GET')).text) as SearchResponse).providers.map((p) => p.state);
  const search = () => searchWeb({ query: '天气', count: 1 }, { config, hostEnv: {}, runSecurity }, new AbortController().signal);
  const logs = () => existsSync(join(dataDir, 'logs')) ? readdirSync(join(dataDir, 'logs')).map((n) => readFileSync(join(dataDir, 'logs', n), 'utf8')).join('') : '';
  return { config, keychain, events, seen, close, call, states, search, logs };
}

it('平台认了才存进钥匙串，下一次搜索就用得上；响应里没有 key 原文', async () => {
  for (const id of ['brave', 'tavily'] as const) {
    const r = await rig();
    expect(await r.states()).toEqual(['available', 'available']);
    await expect(r.search()).rejects.toThrow(NoSearchKey);
    const done = await r.call('PUT', id, { key: ` ${GOOD} ` });
    expect(done.status).toBe(200);
    expect((JSON.parse(done.text) as SearchResponse).providers.find((p) => p.id === id)?.state).toBe('connected');
    expect([...r.keychain]).toEqual([[`yuan/${id}-key`, GOOD]]);
    expect(await r.search()).toMatchObject({ provider: id, hits: [{ title: '标题' }] });
    expect(r.seen).toEqual([GOOD, GOOD]);
    expect(r.events).toEqual([{ type: 'settings.changed', data: { key: 'search' } }]);
    expect(done.text + r.logs() + (await r.call('GET')).text).not.toContain(GOOD);
  }
});

it('平台不认、连不上是两句话，都回 400、都不存；日志记着原始报错、没有 key', async () => {
  const r = await rig();
  const refused = [await r.call('PUT', 'brave', { key: BAD }), await r.call('PUT', 'tavily', { key: BAD })];
  r.close();
  const down = await r.call('PUT', 'brave', { key: BAD });
  expect([...refused, down].map((x) => [x.status, (JSON.parse(x.text) as { error: string }).error])).toEqual([
    [400, 'Brave 不接受此密钥，请到官网重新复制'],
    [400, 'Tavily 不接受此密钥，请到官网重新复制'],
    [400, '无法连接 Brave，请检查网络后重试'],
  ]);
  expect(r.keychain.size).toBe(0);
  expect(await r.states()).toEqual(['available', 'available']);
  expect(r.logs()).toContain('HTTP 422');
  expect(r.logs()).toContain('HTTP 401');
  expect(r.logs()).toMatch(/ECONN(REFUSED|RESET)/); // 长连接还在时是 RESET
  expect(JSON.stringify([refused, down]) + r.logs()).not.toContain(BAD);
});

it('带空格的 key 当场说清，不拿去问平台', async () => {
  const r = await rig();
  const bad = await r.call('PUT', 'brave', { key: '有空 格' });
  expect(bad.status).toBe(400);
  expect(bad.text).toContain('密钥只能是可见的英文字符');
  expect(r.seen).toEqual([]);
  expect((await r.call('PUT', 'bing', { key: GOOD })).status).toBe(404);
});

it('配置里写死成环境变量的不给改、不给删', async () => {
  const r = await rig();
  r.config.search.brave.key = { source: 'env', name: 'YUAN_BRAVE_KEY' };
  for (const x of [await r.call('PUT', 'brave', { key: GOOD }), await r.call('DELETE', 'brave')]) {
    expect(x.status).toBe(400);
    expect(x.text).toContain('环境变量');
  }
  expect(r.keychain.size).toBe(0);
  const view = JSON.parse((await r.call('GET')).text) as SearchResponse;
  expect(view.providers[0]).toMatchObject({ id: 'brave', fixed: true, why: '配置里写的环境变量 YUAN_BRAVE_KEY 没有值' });
});

it('删掉之后变回没配，搜索也用不上了', async () => {
  const r = await rig();
  await r.call('PUT', 'brave', { key: GOOD });
  const gone = await r.call('DELETE', 'brave');
  expect(gone.status).toBe(200);
  expect((JSON.parse(gone.text) as SearchResponse).providers.map((p) => p.state)).toEqual(['available', 'available']);
  expect(r.keychain.size).toBe(0);
  await expect(r.search()).rejects.toThrow(NoSearchKey);
});
