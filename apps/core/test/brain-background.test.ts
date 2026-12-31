// 模型页的后台两件事：判断意图接哪个 Jev（试通才存、密钥只进钥匙串、改完不用重启），整理记忆用哪个 API 模型。
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrainResponse } from '@yuan/shared';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { mountBrain } from '../src/http/brain.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { memoryJSON, memoryModelReady, memoryText } from '../src/memory/llm.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import type { BrainModel, BrainOnce } from '../src/agent/brain/types.ts';
import { ROLES } from '../src/metrics/calls.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import type { ModelKeys } from '../src/secrets.ts';
import { applySettings } from '../src/settings/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { startFakeAnthropic } from './fakes/fake-anthropic.ts';
import { fakeKeychain, testLive, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const JEV = 'http://jev.invalid';
const KEY = 'jev-SECRET-5a6b7c';

function setup(brains?: NonNullable<Parameters<typeof yuanFixture>[0]>['brains']) {
  const kc = fakeKeychain();
  const store = new Map<string, string>();
  const modelKeys: ModelKeys = { get: async (id) => store.get(id), set: async (id, key) => { store.set(id, key); }, delete: async (id) => { store.delete(id); } };
  const f = yuanFixture({ ackJudge: null, runSecurity: kc.runSecurity, modelKeys, ...(brains && { brains }) });
  // 进程内 FakeLLM 拦了全局 fetch；发给假 Jev 的在这里答：密钥对就给一份 ack 形状的答案，不对回 401 并回显请求头（看会不会漏给主人）。
  const jev: { auth: string; body: string }[] = [];
  const llm = vi.mocked(globalThis.fetch).getMockImplementation();
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    // 真 fetch 连不上时抛的是 TypeError('fetch failed')。
    if (request.url.startsWith('http://down.invalid')) throw new TypeError('fetch failed');
    if (!request.url.startsWith(JEV)) return (llm as typeof fetch)(input, init);
    const auth = request.headers.get('authorization') ?? '';
    jev.push({ auth, body: await request.text() });
    if (auth !== `Bearer ${KEY}`) return new Response(`bad key ${auth}`, { status: 401 });
    return Response.json({ usage: { input_tokens: 5, output_tokens: 1 }, answers: { ack: { type: 'noul', noul: 0.1 } } });
  });
  const live = testLive(f.config);
  const app = new Hono();
  mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live,
    security: { env: {}, runSecurity: kc.runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const seen: string[] = [];
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    const text = await res.text(); seen.push(text);
    return { status: res.status, json: JSON.parse(text) as BrainResponse & { error?: string } };
  };
  return { f, kc, jev, live, call, seen };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('判断意图（Jev）', () => {
  it('没接时 null、带默认地址；试不通不存、报错不带上游原文；试通了存进钥匙串、当场生效；断开清掉', async () => {
    const logged = vi.spyOn(console, 'log'); const errored = vi.spyOn(console, 'error'); const warned = vi.spyOn(console, 'warn');
    const { f, kc, jev, live, call, seen } = setup();
    expect((await call('/api/brain')).json.background).toMatchObject({ intent: null, intent_url: 'https://api.typesafe.ai' });

    expect(await call('/api/brain/intent', 'PUT', { model: 'jev-1', base_url: JEV, key: '' })).toMatchObject({ status: 400, json: { error: '要填密钥' } });
    expect(await call('/api/brain/intent', 'PUT', { model: 'jev-1', base_url: 'ftp://x', key: KEY })).toMatchObject({ status: 400, json: { error: '地址要是 http:// 或 https:// 开头的完整网址' } });
    expect(await call('/api/brain/intent', 'PUT', { model: ' ', base_url: JEV, key: KEY })).toMatchObject({ status: 400, json: { error: '要填模型 ID' } });
    expect(await call('/api/brain/intent', 'PUT', { model: 'jev-1', base_url: JEV, key: 'wrong-key' })).toMatchObject({ status: 422, json: { error: '密钥不对' } });
    expect(kc.items.size).toBe(0);
    expect(f.config.models.intent).toBeUndefined();

    const ok = await call('/api/brain/intent', 'PUT', { model: 'jev-1', base_url: JEV, key: KEY });
    expect(ok.status).toBe(200);
    expect(ok.json.background.intent).toEqual({ model: 'jev-1', base_url: JEV, has_key: true });
    expect(kc.items.get('yuan/jev-key')).toBe(KEY);
    expect(f.config.models.intent).toEqual({ model: 'jev-1', base_url: JEV, key: { source: 'keychain', service: 'yuan', account: 'jev-key' } });

    // 不重启：下一句话的意图旁路就问这个 Jev。
    const before = jev.length;
    f.fake.plan.push({ text: '好。' });
    f.say('帮我看看这个仓库'); await f.yuan.settled();
    await waitFor(() => jev.length > before);
    expect(jev.at(-1)?.auth).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(jev.at(-1)?.body ?? '{}')).toMatchObject({ model: 'jev-1' });

    // 密钥留空是不换：拿钥匙串里那把去试。
    const renamed = await call('/api/brain/intent', 'PUT', { model: 'jev-2', base_url: JEV, key: '' });
    expect(renamed.json.background.intent).toEqual({ model: 'jev-2', base_url: JEV, has_key: true });

    const gone = await call('/api/brain/intent', 'DELETE');
    expect(gone.status).toBe(200);
    expect(gone.json.background.intent).toBeNull();
    expect(f.config.models.intent).toBeUndefined();
    expect(kc.items.has('yuan/jev-key')).toBe(false);
    // yaml 里写着也不用：断开记在设置里，重启重新盖上去还是断开的。
    f.config.models.intent = { model: 'from-yaml', base_url: JEV, key: { source: 'env', name: 'YUAN_X' } };
    applySettings(f.ledger, live);
    expect(f.config.models.intent).toBeUndefined();

    expect(seen.join('\n')).not.toContain(KEY);
    expect(seen.join('\n')).not.toContain('wrong-key');
    // 日志和账本里也不留密钥。
    const logs = [...logged.mock.calls, ...errored.mock.calls, ...warned.mock.calls].flat().map(String).join('\n');
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain('wrong-key');
    const rows = JSON.stringify(f.ledger.db.prepare('SELECT * FROM settings').all());
    expect(rows).not.toContain(KEY);
  });

  it('连不上的地址：说连不上，不存', async () => {
    const { f, kc, call } = setup();
    expect(await call('/api/brain/intent', 'PUT', { model: 'jev-1', base_url: 'http://down.invalid', key: KEY })).toMatchObject({ status: 422, json: { error: '连不上这个地址' } });
    expect(kc.items.size).toBe(0);
    expect(f.config.models.intent).toBeUndefined();
  });
});

describe('整理记忆用哪个', () => {
  it('默认配置文件那家；挑了自己加的就由它整理，它不通按 yaml 的档一档档往下；删了回到配置文件那家', async () => {
    const { f, call } = setup();
    const first = (await call('/api/brain')).json.background.consolidate;
    expect(first).toEqual({ value: 'deepseek', options: [{ id: 'deepseek', label: 'deepseek-flash' }], pick: null });

    const { id } = await f.yuan.models.add({ api: 'openai-completions', url: `${f.fake.baseUrl}/custom/v1`, full_url: false, model: 'my-model', label: '我的', max_tokens: 4000 }, 'sk-custom');
    expect(await call('/api/brain/consolidate', 'PUT', { id: 'api-nope' })).toMatchObject({ status: 400 });
    const picked = await call('/api/brain/consolidate', 'PUT', { id });
    expect(picked.status).toBe(200);
    expect(picked.json.background.consolidate).toEqual({ value: id, options: [{ id: 'deepseek', label: 'deepseek-flash' }, { id, label: '我的' }], pick: null });

    const options = { config: f.config, env: { YUAN_TEST_KEY: 'fake' }, system: '你整理记忆', prompt: '整理' };
    const sent = () => f.fake.requests.at(-1);
    f.fake.plan.push({ text: '整理好了' });
    expect(await memoryText(options)).toBe('整理好了');
    expect(sent()?.url).toBe('/custom/v1/chat/completions');
    expect(JSON.parse(sent()?.body ?? '{}')).toMatchObject({ model: 'my-model' });
    expect(sent()?.headers.authorization).toBe('Bearer sk-custom');

    expect((await call('/api/brain/notice', 'PUT', { id })).status).toBe(200);
    const disabled = await call(`/api/brain/${id}/enabled`, 'PUT', { on: false });
    expect(disabled.status).toBe(200);
    expect(disabled.json.background.consolidate).toMatchObject({ value: 'deepseek', options: [{ id: 'deepseek' }] });
    expect(disabled.json.background.notice).toMatchObject({ custom: false, value: 'deepseek', options: [{ id: 'deepseek' }] });
    expect((await call('/api/brain/notice', 'PUT', { id })).status).toBe(400);
    f.fake.plan.push({ text: '用配置文件里的模型整理' });
    expect(await memoryText(options)).toBe('用配置文件里的模型整理');
    expect(JSON.parse(sent()?.body ?? '{}')).toMatchObject({ model: 'deepseek-flash' });
    expect((await call(`/api/brain/${id}/enabled`, 'PUT', { on: true })).status).toBe(200);

    f.config.models.fallback = { provider: 'local', model: 'backup-model' };
    const before = f.fake.requests.length;
    f.fake.plan.push({ status: 500 }, { status: 500 }, { text: '备用整理好了' });
    expect(await memoryText(options)).toBe('备用整理好了');
    expect(f.fake.requests.slice(before).map(r => (JSON.parse(r.body) as { model: string }).model)).toEqual(['my-model', 'deepseek-flash', 'backup-model']);
    f.config.models.fallback = null;

    await f.yuan.models.remove(id);
    expect((await call('/api/brain')).json.background.consolidate.value).toBe('deepseek');
    f.fake.plan.push({ text: '又回来了' });
    expect(await memoryText(options)).toBe('又回来了');
    expect(JSON.parse(sent()?.body ?? '{}')).toMatchObject({ model: 'deepseek-flash' });
  });

  it('配置文件没配模型：挑了自己加的，后台记忆调用也能走', async () => {
    const { f, call } = setup();
    f.config.models.router = null;
    expect((await call('/api/brain')).json.background.consolidate).toEqual({ value: null, options: [], pick: null });
    expect(await memoryModelReady({ config: f.config, env: {} })).toBe(false);
    const { id } = await f.yuan.models.add({ api: 'openai-completions', url: `${f.fake.baseUrl}/custom/v1`, full_url: false, model: 'my-model', label: '', max_tokens: 4000 }, 'sk-custom');
    expect((await call('/api/brain/consolidate', 'PUT', { id })).json.background.consolidate.value).toBe(id);
    expect(await memoryModelReady({ config: f.config, env: {} })).toBe(true);
  });
});

describe('整理记忆：自加模型的格式和点名的档', () => {
  it('挑了 Anthropic 格式的自加模型：整理真的打到它的地址，带的是它的密钥', async () => {
    const { f, call } = setup();
    const anthropic = await startFakeAnthropic();
    vi.mocked(globalThis.fetch).mockRestore(); // 假 Anthropic 是真端口，放过进程内 FakeLLM 对 fetch 的拦截
    try {
      const { id } = await f.yuan.models.add({ api: 'anthropic-messages', url: anthropic.baseUrl, full_url: false, model: 'claude-custom', label: '我的 Claude', max_tokens: 4000 }, 'sk-ant-custom');
      expect((await call('/api/brain/consolidate', 'PUT', { id })).json.background.consolidate.value).toBe(id);
      anthropic.plan.push({ text: '整理好了' });
      expect(await memoryText({ config: f.config, env: {}, system: '你整理记忆', prompt: '整理' })).toBe('整理好了');
      const sent = anthropic.requests.at(-1);
      expect(sent?.url).toContain('/v1/messages');
      expect(JSON.parse(sent?.body ?? '{}')).toMatchObject({ model: 'claude-custom' });
      expect(sent?.headers['x-api-key']).toBe('sk-ant-custom');
    } finally { await anthropic.close(); }
  });

  it('调用方自己点了档（fallback）：不被主人挑的顶替', async () => {
    const { f, call } = setup();
    const { id } = await f.yuan.models.add({ api: 'openai-completions', url: `${f.fake.baseUrl}/custom/v1`, full_url: false, model: 'my-model', label: '我的', max_tokens: 4000 }, 'sk-custom');
    await call('/api/brain/consolidate', 'PUT', { id });
    f.config.models.fallback = { provider: 'local', model: 'backup-model' };
    f.fake.plan.push({ text: '备用答的' });
    expect(await memoryText({ config: f.config, env: { YUAN_TEST_KEY: 'fake' }, system: '你整理记忆', prompt: '整理', model: 'fallback' })).toBe('备用答的');
    const sent = f.fake.requests.at(-1);
    expect(sent?.url).not.toContain('/custom/');
    expect(JSON.parse(sent?.body ?? '{}')).toMatchObject({ model: 'backup-model' });
  });
});

// 能一次问答的订阅 CLI 替身：按剧本回，null 是没正常收尾；记下收到的问。
class OnceBrain extends ScriptedBrain {
  readonly asked: BrainOnce[] = [];
  readonly replies: (string | null)[] = [];
  constructor() { super('claude', () => ''); }
  override async listModels(): Promise<BrainModel[]> {
    return [{ id: 'claude-a', label: 'A', efforts: ['low', 'high'], defaultEffort: 'low' }, { id: 'claude-b', label: 'B', efforts: [] }];
  }
  async once(o: BrainOnce) {
    this.asked.push(o);
    const text = this.replies.shift() ?? null;
    return text === null ? null : { text, usage: { ...zeroUsage(), input: 7, output: 3, totalTokens: 10 } };
  }
}

describe('整理记忆：挑订阅 CLI', () => {
  const choose = (call: ReturnType<typeof setup>['call'], body: object) => call('/api/brain/consolidate', 'PUT', { id: 'claude', ...body });
  const consolidate = async (call: ReturnType<typeof setup>['call']) => (await call('/api/brain')).json.background.consolidate;
  const calls = (f: ReturnType<typeof setup>['f']) => f.ledger.db.prepare('SELECT role, provider, model FROM model_calls').all();
  const run = (f: ReturnType<typeof setup>['f']) => memoryJSON({ config: f.config, env: { YUAN_TEST_KEY: 'fake' }, prompt: '整理规格', parse: (v) => v as { ok: boolean },
    record: { ledger: f.ledger, dataDir: f.dataDir, role: ROLES.consolidate } });

  it('连着能问答的 CLI 才出现在可选里；只换提供方跟它的默认；点了型号档位就是点的；型号不是它的不收', async () => {
    const brain = new OnceBrain(); const { f, call } = setup({ claude: brain });
    expect((await consolidate(call)).options).toEqual([{ id: 'deepseek', label: 'deepseek-flash' }, { id: 'claude', label: expect.any(String) }]);

    expect((await choose(call, {})).json.background.consolidate).toMatchObject({ value: 'claude', pick: { model: 'claude-a', effort: 'low' } });
    expect((await choose(call, { model: 'claude-a', effort: 'high' })).json.background.consolidate).toMatchObject({ value: 'claude', pick: { model: 'claude-a', effort: 'high' } });
    expect((await choose(call, { model: 'claude-b', effort: null })).json.background.consolidate.pick).toEqual({ model: 'claude-b', effort: null });
    expect((await choose(call, { model: 'gpt-x', effort: null })).status).toBe(409);
    expect((await choose(call, { model: 'claude-b', effort: 'high' })).status).toBe(409);
    expect((await consolidate(call)).pick).toEqual({ model: 'claude-b', effort: null });

    // 换回 API 后点过的清掉，再选回来跟默认。
    const back = (await call('/api/brain/consolidate', 'PUT', { id: 'deepseek' })).json.background.consolidate;
    expect(back).toMatchObject({ value: 'deepseek', pick: null });
    expect((await choose(call, {})).json.background.consolidate.pick).toEqual({ model: 'claude-a', effort: 'low' });
    expect(f.fake.requests).toHaveLength(0);
  });

  it('挑了 CLI：整理由它答，围栏照样解析，调用记在它名下；它没答出来就落到 yaml 的档', async () => {
    const brain = new OnceBrain(); const { f, call } = setup({ claude: brain });
    await choose(call, { model: 'claude-a', effort: 'high' });

    brain.replies.push('```json\n{"ok":true}\n```');
    expect((await run(f)).value).toEqual({ ok: true });
    expect(brain.asked.at(-1)).toMatchObject({ model: 'claude-a', effort: 'high', system: '整理规格' });
    expect(calls(f)).toEqual([{ role: 'consolidate', provider: 'claude', model: 'claude-a' }]);
    expect(f.fake.requests).toHaveLength(0);

    f.fake.plan.push({ text: '{"ok":false}' });
    brain.replies.push(null);
    expect((await run(f)).value).toEqual({ ok: false });
    expect(f.fake.requests).toHaveLength(1);
  });

  it('停用或移出次序后：选项里没有，值回到 deepseek，整理走 yaml 的档', async () => {
    const brain = new OnceBrain(); const { f, call } = setup({ claude: brain });
    await choose(call, {});
    f.yuan.chain.setOff('claude', true);
    expect(await consolidate(call)).toMatchObject({ value: 'deepseek', options: [{ id: 'deepseek', label: 'deepseek-flash' }] });
    f.fake.plan.push({ text: '{"ok":true}' });
    await run(f);
    expect(brain.asked).toHaveLength(0);

    f.yuan.chain.setOff('claude', false);
    expect((await consolidate(call)).value).toBe('claude');
    f.ledger.db.prepare("DELETE FROM brain_order WHERE brain = 'claude'").run();
    expect((await consolidate(call)).value).toBe('deepseek');
  });
});
