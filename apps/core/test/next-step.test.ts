import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { dump } from 'js-yaml';
import type { MessagesResponse } from '@yuan/shared';
import { createCore } from '../src/start.ts';
import { failureWords } from '../src/log.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';

let core: Awaited<ReturnType<typeof createCore>> | undefined;
let fake: Awaited<ReturnType<typeof startFakeLLM>> | undefined;
afterEach(async () => { await core?.close(); core = undefined; await fake?.close(); fake = undefined; });

it('没配模型时指向模型页；在看板加好模型，没答的那句马上自己答上', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-next-'));
  fake = await startFakeLLM();
  const config = testConfig(dataDir, fake.baseUrl);
  config.models.router = null;
  writeFileSync(join(dataDir, 'config/yuan.yaml'), dump(config));
  const keys = new Map<string, string>();
  core = await createCore({ dataDir, env: {}, port: 0, output: () => {},
    modelKeys: { get: async (id) => keys.get(id), set: async (id, key) => { keys.set(id, key); }, delete: async (id) => { keys.delete(id); } } });
  const client = await boardClient(dataDir, core.port);
  const post = (path: string, body: unknown) => client(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const history = async () => (await client('/api/messages')).json() as Promise<MessagesResponse>;
  await post('/api/messages', { text: '在吗' });
  await waitFor(async () => (await history()).status === 'failed');
  expect(await history()).toMatchObject({ failure_text: '还没配置模型，消息已记录', failure_action: 'models' });
  fake.plan.push({ text: 'ok' }, { text: '在的' });
  const added = await post('/api/brain/models', { api: 'openai-completions', url: `${fake.baseUrl}/v1`, full_url: false, model: 'my-model', label: '', max_tokens: 4000, key: 'fake-only-key' });
  expect(added.status).toBe(200);
  // 定时重试是 30 秒一次，这里 4 秒内就要答上。
  await waitFor(async () => (await history()).messages.some((m) => m.text === '在的'), 4000);
  expect(await (await client('/api/meta')).json()).toMatchObject({ model_configured: true });
});

it('key 不对、余额用完带去模型页的动作，连不上不带；话里不再叫人重启', async () => {
  for (const [status, action] of [[401, 'models'], [402, 'models'], [500, undefined]] as const) {
    const f = yuanFixture();
    f.fake.plan.push({ status }, { status }, { status }, { status });
    f.say('在吗'); await f.yuan.settled();
    const done = f.events.findLast((e) => e.type === 'chat.done');
    expect(done?.data).toMatchObject({ ok: false });
    expect((done?.data as { action?: string }).action).toBe(action);
    expect(f.yuan.failureHint).not.toContain('重启');
  }
});

it('想的时候状态里写着在等哪一家，换家后标出换过了', async () => {
  const keys = new Map<string, string>();
  const f = yuanFixture({ modelKeys: { get: async (id) => keys.get(id), set: async (id, key) => { keys.set(id, key); }, delete: async (id) => { keys.delete(id); } } });
  f.yuan.chain.chain();
  const second = await f.yuan.models.add({ api: 'openai-completions', url: `${f.fake.baseUrl}/v1`, full_url: false, model: 'm2', label: '备用家', max_tokens: 1000 }, 'sk-x');
  f.yuan.chain.setChain(['deepseek', second.id]);
  f.fake.plan.push({ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }, { text: '在' });
  f.say('在吗'); await f.yuan.settled();
  expect(f.events.flatMap((e) => e.type === 'agent.status' && e.data.brain ? [e.data.brain] : []))
    .toEqual([{ label: 'DeepSeek', switched: false }, { label: '备用家', switched: true }]);
});

it('失败原因只分真能分清的几类', () => {
  const of = (code: string) => failureWords(Object.assign(new Error('/secret/path'), { code }));
  expect([of('ENOSPC'), of('EACCES'), of('SQLITE_FULL'), of('SQLITE_READONLY_DBMOVED')]).toEqual(Array(4).fill('磁盘满了或没权限写'));
  expect([of('SQLITE_BUSY'), of('SQLITE_CORRUPT')]).toEqual(Array(2).fill('账本数据库忙或坏了'));
  expect([of('SQLITE_CONSTRAINT'), failureWords(new Error('x'))]).toEqual(Array(2).fill('出错了，原因在日志里'));
});

it('记忆接口出错：回一句说得清的话，原因进日志、不进回应', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  f.ledger.db.exec('DROP TABLE forget_proposals');
  const res = await client('/api/memory/forget/proposals');
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: '出错了，原因在日志里' });
  const log = readdirSync(join(f.dataDir, 'logs')).filter((n) => n.startsWith('core-')).map((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8')).join('');
  expect(log).toContain('"path":"/api/memory/forget/proposals"');
  expect(log).toContain('no such table');
});
