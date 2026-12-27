import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { UsageResponse } from '@yuan/shared';
import { AcpBrain } from '../src/agent/brain/acp.ts';
import { Ledger } from '../src/ledger/db.ts';
import { setSetting } from '../src/settings/store.ts';
import { createCore } from '../src/start.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, connectProviders, present, testConfig, waitFor } from './helpers.ts';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture(cli = false, partialFailure = false) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-quota-wiring-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const fake = await startFakeLLM(); cleanups.push(() => fake.close());
  testConfig(dir, fake.baseUrl);
  const ledger = new Ledger(dir); cleanups.push(() => ledger.close());
  connectProviders(ledger.db, ['codex', 'claude', ...(cli ? ['antigravity'] : [])]);
  if (cli) setSetting(ledger, 'brain.chain', ['antigravity']);
  const readQuota = vi.fn(async () => {
    if (partialFailure) await delay(30);
    return [{ window: 'primary', windowMins: 300, usedPct: 25, resetsAt: new Date(Date.now() + 3600000).toISOString() }];
  });
  const codex = Object.assign(new ScriptedBrain('codex', () => 'ok'), { readQuota });
  const claude = Object.assign(new ScriptedBrain('claude', () => 'ok'), { readQuota: async () => { throw new Error('Claude 刷新失败'); } });
  const log = join(dir, 'acp.jsonl');
  const core = await createCore({ dataDir: dir, port: 0, env: { HOME: dir, PATH: process.env.PATH, YUAN_TEST_KEY: 'fake' }, output: () => {},
    brains: base => ({ codex, ...(partialFailure && { claude }), ...(cli && { antigravity: new AcpBrain({ ...base, kind: { id: 'antigravity', command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url)), `--log=${log}`, '--mode=no-usage-cmd'], login: 'fake' } }) }) }) });
  cleanups.push(() => core.close());
  const client = await boardClient(dir, core.port);
  const say = async (text: string) => {
    expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).status).toBe(202);
    await waitFor(async () => (await (await client('/api/messages')).json() as { status: string }).status === 'idle', 15000);
  };
  return { fake, readQuota, client, say, log };
}

it('真实启动工厂把 get_quota 注册给内置 API 大脑，默认刷新与看板共用回调和额度数据', async () => {
  const f = await fixture();
  f.fake.plan.push({ text: '', toolCalls: [{ name: 'get_quota', arguments: {}, id: 'quota-1' }] }, { text: '查完了' });
  await f.say('查各家额度');
  const bodies = f.fake.requests.map(r => JSON.parse(r.body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] });
  expect(bodies[0]?.tools?.some(t => t.function.name === 'get_quota')).toBe(true);
  expect(f.readQuota).toHaveBeenCalledOnce();
  const result = JSON.parse(String(present(bodies.at(-1)?.messages.find(m => m.role === 'tool')).content)) as Record<string, unknown>;
  const page = await (await f.client('/api/settings/usage')).json() as UsageResponse;
  const quotas = page.quotas.map(g => ({ id: g.id, label: g.label, quotas: g.quotas.map(q => ({
    window: q.window, label: q.label, left_pct: q.left_pct, resets_at: q.resets_at, read_at: q.read_at,
  })) }));
  expect(result).toMatchObject({ quotas, refresh: { requested: true, status: 'refreshed' }, workers: expect.arrayContaining([{ name: 'codex', quota_group: 'codex', running: 0, status: expect.any(Object), family: expect.any(String), model: null, note: expect.any(String) }]) });
  expect((await f.client('/api/settings/usage/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(204);
  expect(f.readQuota).toHaveBeenCalledTimes(2);
});

it('外部 ACP 大脑经真实 MCP tools/list 看得到、tools/call 能查实时额度', async () => {
  const f = await fixture(true);
  await f.say('quota');
  const calls = readFileSync(f.log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; list?: { tools: { name: string; description: string }[] }; call?: { isError: boolean; content: { text: string }[] } });
  const rpc = present(calls.find(c => c.method === 'quota-mcp'));
  expect(rpc.list?.tools.find(t => t.name === 'get_quota')?.description).toContain('派活');
  expect(rpc.call?.isError).toBe(false);
  expect(JSON.parse(present(rpc.call?.content[0]?.text))).toMatchObject({ refresh: { requested: true, status: 'refreshed' }, quotas: [{ id: 'codex', quotas: [{ left_pct: 75, read_at: expect.any(String), resets_at: expect.any(String) }] }] });
  expect(f.readQuota).toHaveBeenCalledOnce();
});

it('一家刷新失败会等其他家采样完成再降级，返回失败原因和其他家的新额度', async () => {
  const f = await fixture(false, true);
  f.fake.plan.push({ text: '', toolCalls: [{ name: 'get_quota', arguments: {}, id: 'quota-partial' }] }, { text: '查完了' });
  await f.say('查实时额度');
  const body = JSON.parse(present(f.fake.requests.at(-1)).body) as { messages: { role: string; content: string }[] };
  const result = JSON.parse(present(body.messages.find(m => m.role === 'tool')).content) as unknown;
  expect(result).toMatchObject({ refresh: { status: 'failed', error: 'Claude 刷新失败' }, quotas: [{ id: 'codex', quotas: [{ left_pct: 75, read_at: expect.any(String) }] }] });
  expect(f.readQuota).toHaveBeenCalledOnce();
});
