import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import type { BrainResponse, CustomModel } from '@yuan/shared';
import { acceptInput } from '../src/agent/input.ts';
import { blindNote } from '../src/agent/brain/cli.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { mountBrain } from '../src/http/brain.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { Ledger } from '../src/ledger/db.ts';
import { readArchive } from '../src/memory/archive.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import type { ModelKeys } from '../src/secrets.ts';
import { createCore } from '../src/start.ts';
import { startFakeAnthropic, UPSTREAM_TEXT } from './fakes/fake-anthropic.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, fakeKeychain, testConfig, testLive } from './helpers.ts';
import { SLOW } from './slow.ts';

// 主人在模型页加自己的 API 模型：试通才存、密钥只进钥匙串（这里是内存替身）、排到最前就由它答话。
vi.setConfig({ testTimeout: 30000 * SLOW });
const KEY = 'sk-test-SECRET-9f8e7d6c';
const NEW_KEY = 'sk-test-ROTATED-1a2b3c4d';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function memoryKeys() {
  const store = new Map<string, string>();
  const keys: ModelKeys = { get: async (id) => store.get(id), set: async (id, key) => { store.set(id, key); }, delete: async (id) => { store.delete(id); } };
  return { store, keys };
}

async function setup(provider: 'openai-completions' | 'anthropic-messages' = 'openai-completions') {
  // 配置文件那家（DeepSeek 位）和自加模型各用各的假端点，免得元的旁路调用抢了剧本。
  const router = provider === 'openai-completions' ? await startFakeLLM() : await startFakeAnthropic();
  const openai = await startFakeLLM();
  const anthropic = await startFakeAnthropic();
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-models-'));
  const config = testConfig(dataDir, router.baseUrl);
  if (config.providers.local) config.providers.local.api = provider;
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'Asia/Shanghai' });
  const { store, keys } = memoryKeys();
  const y = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {}, retryDelaysMs: [0, 0, 0], modelKeys: keys });
  cleanups.push(async () => { await y.close(); ledger.close(); await router.close(); await openai.close(); await anthropic.close(); });
  const app = new Hono();
  mountBrain(app, { chain: y.chain, models: y.models, permits: new BrainPermits(ledger, { onChange: () => {} }), ledger, live: testLive(config), security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const seen: string[] = [];
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: JSON.parse(text) as BrainResponse & { error?: string } };
  };
  const model = (over: Partial<CustomModel & { key: string }> = {}) =>
    ({ api: 'openai-completions', url: `${openai.baseUrl}/v1`, full_url: false, model: 'my-model', label: '', max_tokens: 4000, key: KEY, ...over });
  const add = async (over: Partial<CustomModel & { key: string }> = {}) => {
    const r = await call('/api/brain/models', 'POST', model(over));
    expect(r.status).toBe(200);
    const custom = r.json.brains.filter((b) => b.custom);
    return { ...r, id: custom.at(-1)?.id ?? '' };
  };
  const putFirst = async (id: string) => {
    const chain = (await call('/api/brain')).json.chain;
    expect((await call('/api/brain/chain', 'PUT', { chain: [id, ...chain.filter((o) => o !== id)] })).status).toBe(200);
  };
  const say = async (text: string, files?: string[]) => {
    acceptInput({ writer, ledger, yuan: y }, { source: 'chat', via: 'web', text, ...(files && { files }) });
    await y.settled();
    return readArchive(dataDir, config.agent.device_id).filter((e) => e.type === 'assistant_message').at(-1);
  };
  const rows = (sql: string) => ledger.db.prepare(sql).all();
  return { dataDir, ledger, y, store, router, openai, anthropic, call, seen, model, add, putFirst, say, rows };
}

// 账本每张表的每个值、数据目录里每个文件，拼成一大段字符串，好查有没有漏出密钥。
function everything(dataDir: string, ledger: Ledger): string {
  const tables = ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
  const db = tables.map((t) => JSON.stringify(ledger.db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
  return `${db}\n${walk(dataDir).filter((p) => !/ledger\.db/.test(p)).map((p) => readFileSync(p, 'latin1')).join('\n')}`;
}

it('加一个 OpenAI 格式的模型：真拿密钥去试通，排最后，看不到密钥；挪到第一由它答话', async () => {
  const t = await setup();
  const r = await t.add({ label: '我的模型' });
  expect(t.openai.requests).toHaveLength(1);
  expect(t.openai.requests[0]?.url).toBe('/v1/chat/completions');
  expect(t.openai.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(r.id).toMatch(/^api-[0-9a-f]{8}$/);
  expect(r.json.order.at(-1)).toBe(r.id);
  expect(r.json.brains.find((b) => b.id === r.id)).toMatchObject({ kind: 'api', label: '我的模型', pick: { model: 'my-model' },
    custom: { api: 'openai-completions', url: `${t.openai.baseUrl}/v1`, full_url: false, model: 'my-model', label: '我的模型', max_tokens: 4000 } });
  expect(r.json).toMatchObject({ max_tokens: 8000, formats: [{ id: 'openai-completions' }, { id: 'anthropic-messages' }] });
  expect(t.store.get(r.id)).toBe(KEY);

  await t.putFirst(r.id);
  t.openai.plan.push({ text: '自加模型来答' });
  expect((await t.say('你好'))?.text).toBe('自加模型来答');
  const turn = JSON.parse(t.openai.requests.at(-1)?.body ?? '{}') as { model: string; max_tokens: number; store?: unknown };
  expect(turn).toMatchObject({ model: 'my-model', max_tokens: 4000 });
  expect(turn.store).toBeUndefined();

  await t.call('/api/brain');
  for (const text of t.seen) expect(text).not.toContain(KEY);
  expect(everything(t.dataDir, t.ledger)).not.toContain(KEY);
});

it('加一个 Anthropic Messages 格式的模型，它能答话', async () => {
  const t = await setup();
  const r = await t.add({ api: 'anthropic-messages', url: t.anthropic.baseUrl, model: 'claude-x' });
  expect(t.anthropic.requests[0]?.url).toMatch(/^\/v1\/messages(\?|$)/);
  expect(t.anthropic.requests[0]?.headers['x-api-key']).toBe(KEY);
  await t.putFirst(r.id);
  t.anthropic.plan.push({ text: '从 Anthropic 来' });
  expect((await t.say('你好'))?.text).toBe('从 Anthropic 来');
  expect(JSON.parse(t.anthropic.requests.at(-1)?.body ?? '{}')).toMatchObject({ model: 'claude-x', max_tokens: 4000, stream: true });
});

it('完整地址开着就原样打到那个地址，关着就在后面拼接口路径', async () => {
  const t = await setup();
  await t.add({ url: `${t.openai.baseUrl}/gateway/chat?tenant=me`, full_url: true });
  expect(t.openai.requests.at(-1)?.url).toBe('/gateway/chat?tenant=me');
  await t.add({ url: `${t.openai.baseUrl}/compat`, full_url: false });
  expect(t.openai.requests.at(-1)?.url).toBe('/compat/chat/completions');
  await t.add({ api: 'anthropic-messages', url: `${t.anthropic.baseUrl}/proxy/messages`, full_url: true });
  expect(t.anthropic.requests.at(-1)?.url).toBe('/proxy/messages');
});

it('试不通返回 422 和一句短话，什么都不存，不带上游原文也不带密钥', async () => {
  const t = await setup();
  const orderBefore = t.rows('SELECT * FROM brain_order');
  const fail = async (over: Partial<CustomModel & { key: string }>, word: string) => {
    const r = await t.call('/api/brain/models', 'POST', t.model(over));
    expect(r).toMatchObject({ status: 422, json: { error: word } });
  };
  t.openai.plan.push({ status: 401 });
  await fail({}, '密钥不对');
  t.openai.plan.push({ status: 404 });
  await fail({}, '地址或模型 ID 不对');
  t.openai.plan.push({ status: 429 });
  await fail({}, '限流了');
  t.openai.plan.push({ status: 500 });
  await fail({}, '服务报错 500');
  t.anthropic.plan.push({ status: 401 });
  await fail({ api: 'anthropic-messages', url: t.anthropic.baseUrl }, '密钥不对');
  await fail({ url: 'http://127.0.0.1:1/v1' }, '连不上这个地址');

  expect(t.rows('SELECT * FROM brain_models')).toEqual([]);
  expect(t.rows('SELECT * FROM brain_order')).toEqual(orderBefore);
  expect(t.store.size).toBe(0);
  for (const text of t.seen) for (const leak of [KEY, 'fake provider error', UPSTREAM_TEXT]) expect(text).not.toContain(leak);
  expect(everything(t.dataDir, t.ledger)).not.toContain(KEY);
});

it('请求体不对返回 400，错误里不带请求体原文', async () => {
  const t = await setup();
  expect(await t.call('/api/brain/models', 'POST', t.model({ url: 'ftp://x' }))).toMatchObject({ status: 400 });
  expect(await t.call('/api/brain/models', 'POST', t.model({ key: '' }))).toMatchObject({ status: 400, json: { error: '要填密钥' } });
  expect(await t.call('/api/brain/models', 'POST', t.model({ key: `${KEY} "x"` }))).toMatchObject({ status: 400 });
  expect(await t.call('/api/brain/models', 'POST', { ...t.model(), extra: KEY })).toMatchObject({ status: 400 });
  for (const text of t.seen) expect(text).not.toContain(KEY);
  expect(t.openai.requests).toHaveLength(0);
});

it('改模型：密钥留空就拿存着的去试，填了新的就换掉', async () => {
  const t = await setup();
  const { id } = await t.add();
  const r = await t.call(`/api/brain/models/${id}`, 'PUT', t.model({ key: '', label: '改个名', max_tokens: 2000 }));
  expect(r.status).toBe(200);
  expect(t.openai.requests.at(-1)?.headers.authorization).toBe(`Bearer ${KEY}`);
  expect(r.json.brains.find((b) => b.id === id)).toMatchObject({ label: '改个名', custom: { max_tokens: 2000 } });
  expect(t.store.get(id)).toBe(KEY);

  t.openai.plan.push({ status: 401 });
  expect(await t.call(`/api/brain/models/${id}`, 'PUT', t.model({ key: NEW_KEY }))).toMatchObject({ status: 422, json: { error: '密钥不对' } });
  expect(t.store.get(id)).toBe(KEY);
  expect((await t.call(`/api/brain/models/${id}`, 'PUT', t.model({ key: NEW_KEY }))).status).toBe(200);
  expect(t.openai.requests.at(-1)?.headers.authorization).toBe(`Bearer ${NEW_KEY}`);
  expect(t.store.get(id)).toBe(NEW_KEY);
  expect((await t.call('/api/brain/models/api-00000000', 'PUT', t.model())).status).toBe(404);
  for (const text of t.seen) for (const key of [KEY, NEW_KEY]) expect(text).not.toContain(key);
});

it('删掉排第一的模型：行、次序、档位、密钥都清掉，下一句由下一个答', async () => {
  const t = await setup();
  const a = await t.add({ label: 'A' });
  const b = await t.add({ label: 'B', model: 'second' });
  await t.putFirst(b.id);
  await t.putFirst(a.id);
  const r = await t.call(`/api/brain/models/${a.id}`, 'DELETE');
  expect(r.status).toBe(200);
  expect(r.json.order).not.toContain(a.id);
  expect(r.json.brains.some((v) => v.id === a.id)).toBe(false);
  expect(t.store.has(a.id)).toBe(false);
  expect(t.rows(`SELECT * FROM brain_models WHERE id='${a.id}'`)).toEqual([]);
  expect(t.rows(`SELECT * FROM brain_order WHERE brain='${a.id}'`)).toEqual([]);
  expect(t.rows(`SELECT * FROM brain_picks WHERE brain='${a.id}'`)).toEqual([]);

  t.openai.plan.push({ text: 'B 来答' });
  expect((await t.say('还在吗'))?.text).toBe('B 来答');
  expect(JSON.parse(t.openai.requests.at(-1)?.body ?? '{}')).toMatchObject({ model: 'second' });
  expect((await t.call(`/api/brain/models/${a.id}`, 'DELETE')).status).toBe(404);
});

it('钥匙串里没有密钥的模型显示「没存密钥」，排第一也跳过它', async () => {
  const t = await setup();
  const { id } = await t.add();
  await t.putFirst(id);
  t.store.delete(id);
  expect((await t.call('/api/brain')).json.brains.find((b) => b.id === id)).toMatchObject({ unavailable: { reason: '没存密钥' } });
  t.router.plan.push({ text: '配置文件那家来答' });
  expect((await t.say('你好'))?.text).toContain('配置文件那家来答');
});

it('配置文件里的那家走 Anthropic Messages 也能答话', async () => {
  const t = await setup('anthropic-messages');
  const reply = await t.say('你好');
  expect(reply?.text).toBe('Anthropic 回复');
  expect(t.router.requests.some((r) => r.url.startsWith('/v1/messages') && r.headers['x-api-key'] === 'fake')).toBe(true);
});

it('起整个 core 时这几个接口要登录，模型密钥走传进来的替身', async () => {
  const openai = await startFakeLLM();
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-models-core-'));
  testConfig(dataDir, openai.baseUrl);
  const { store, keys } = memoryKeys();
  const core = await createCore({ dataDir, env: {}, port: 0, output: () => {}, modelKeys: keys });
  cleanups.push(async () => { await core.close(); await openai.close(); });
  const base = `http://yuan.localhost:${core.port}`;
  const anonymous = await fetch(`${base}/api/brain/models`, { method: 'POST', headers: { Host: `yuan.localhost:${core.port}`, Origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ api: 'openai-completions', url: `${openai.baseUrl}/v1`, full_url: false, model: 'm', label: '', max_tokens: 100, key: KEY }) });
  expect(anonymous.status).toBe(401);
  expect(openai.requests).toHaveLength(0);
  const client = await boardClient(dataDir, core.port);
  const res = await client('/api/brain/models', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api: 'openai-completions', url: `${openai.baseUrl}/v1`, full_url: false, model: 'm', label: '', max_tokens: 100, key: KEY }) });
  expect(res.status).toBe(200);
  expect(await res.text()).not.toContain(KEY);
  expect([...store.values()]).toEqual([KEY]);
});

// 几十字节的真 PNG：1×1 像素。
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngFile = (dir: string, name = 'cat.png') => { const path = join(dir, name); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };

type Body = { messages: { role: string; content: string | { type: string; text?: string; source?: unknown; image_url?: unknown }[] }[] };
const turnBody = (requests: { body: string }[], text: string) => JSON.parse(requests.findLast((r) => r.body.includes(text))?.body ?? '{}') as Body;

it('Anthropic 格式的自加模型看得到主人发的图：请求体带 base64 图块，元把它的描述回给主人', async () => {
  const t = await setup();
  const png = pngFile(mkdtempSync(join(tmpdir(), 'yuan-img-')));
  await t.putFirst((await t.add({ api: 'anthropic-messages', url: t.anthropic.baseUrl, model: 'claude-x' })).id);
  t.anthropic.plan.push({ text: '图里是一个白点' });
  expect((await t.say('看看这张', [png]))?.text).toBe('图里是一个白点');
  const content = turnBody(t.anthropic.requests, '看看这张').messages.at(-1)?.content;
  expect(content).toContainEqual(expect.objectContaining({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }));
  expect(JSON.stringify(content)).not.toContain('元提示');
});

it('配置文件那家（OpenAI 兼容、不是 api.openai.com）看不了图：不发图，正文后面照实提示', async () => {
  const t = await setup();
  const png = pngFile(mkdtempSync(join(tmpdir(), 'yuan-img-')));
  t.router.plan.push({ text: '我看不了这张图' });
  expect((await t.say('看看这张', [png]))?.text).toBe('我看不了这张图');
  const body = turnBody(t.router.requests, '看看这张');
  const last = body.messages.at(-1);
  expect(last?.role).toBe('user');
  expect(typeof last?.content).toBe('string');
  expect(String(last?.content).endsWith(`\n\n${blindNote(1)}`)).toBe(true);
  expect(JSON.stringify(body)).not.toContain('image_url');
  expect(JSON.stringify(body)).not.toContain(PNG);
});
