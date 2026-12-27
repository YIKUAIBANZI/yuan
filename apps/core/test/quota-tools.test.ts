import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiModel } from '../src/agent/brain/api-models.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { setSetting } from '../src/settings/store.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { usageView } from '../src/settings/usage-view.ts';
import { present, testConfig, testLive, testWorkers } from './helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const NOW = new Date('2026-12-13T12:00:00Z');
const READ_AT = '2026-12-13T11:50:00Z';
const RESET = '2026-12-13T13:00:00Z';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-quota-tool-'));
  const live = testLive(testConfig(dir, 'http://127.0.0.1:1'));
  const ledger = new Ledger(dir);
  cleanups.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  live.workers = testWorkers({
    'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath },
    codex: { adapter: 'codex-acp', executable: 'bundled' },
    antigravity: { adapter: 'acp', agent: 'antigravity', executable: 'missing-quota-test-agent' },
    api: { adapter: 'yuan-agent', executable: 'bundled', model: 'api-test' },
  });
  const apiModels = (): ApiModel[] => [{ id: 'api-test', label: 'API 工人', spec: { provider: 'api-test', model: 'm', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1' } }];
  const deps = { ledger, live, env: { HOME: dir, PATH: '' }, apiModels };
  const sample = (who = 'brain:claude', usedPct = 30, at = READ_AT, window = 'five_hour', resetsAt: string | null = RESET) =>
    quotaSample(ledger, { who, window, usedPct, at, windowMins: 300, resetsAt });
  const { quotaTools } = await import('../src/agent/tools/quota.ts');
  const tool = (quota?: () => Promise<void>) => present(quotaTools({ ...deps, quota, now: () => NOW })().find(t => t.name === 'get_quota'));
  return { deps, ledger, live, dir, sample, tool, quotaTools };
}

it('额度工具复用看板读数和今日预算，映射所有工人的额度组、状态和在跑数量；只读缓存不刷新', async () => {
  const f = await fixture();
  f.sample(); f.sample('claude-code', 40, '2026-12-13T11:55:00Z');
  f.sample('brain:codex', 100, READ_AT, 'primary');
  f.sample('brain:antigravity', 15, READ_AT, 'Gemini Models/300');
  f.sample('brain:antigravity', 25, READ_AT, 'Claude and GPT models/300');
  f.sample('brain:claude', 99, READ_AT, 'seven_day', '2026-12-12T12:00:00Z');
  f.ledger.db.prepare("INSERT INTO model_calls(role,provider,model,attempt,input_tokens,cache_hit_tokens,cache_miss_tokens,output_tokens,at) VALUES('brain','claude','m',1,100,0,100,20,?)").run(READ_AT);
  f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,usage,created_at,updated_at) VALUES('t','t','g','working','{}',?, ?, ?)").run(JSON.stringify({ input: 80, cache_read: 0, cache_write: 0, output: 0, total: 80 }), READ_AT, READ_AT);
  for (const [id, status, ended] of [['a', 'running', null], ['b', 'queued', null], ['c', 'completed', READ_AT]] as const) {
    f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,worker,node_id,status,ended_at) VALUES(?,'t','claude-code','mac',?,?)").run(id, status, ended);
  }
  f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('a','worker_quota',?,?)").run(JSON.stringify({ raw: "You've hit your weekly limit", reset_text: null, message: '额度用完' }), READ_AT);
  setSetting(f.ledger, 'budget', { day_tokens: 1000, ticket_tokens: 500 });
  f.live.watchdog.budget.tokens = 500;
  const refresh = vi.fn(async () => {});
  const result = await f.tool(refresh).execute('q', { refresh: false });
  const page = usageView(f.deps, { range: '7d', source: 'all' }, NOW);
  expect(result.details).toMatchObject({ checked_at: NOW.toISOString(), quotas: page.quotas, limits: page.limits, refresh: { requested: false, status: 'cached' } });
  expect(page.limits.day.used).toBe(200);
  expect(result.details).toMatchObject({ workers: [
    { name: 'claude-code', quota_group: 'claude', status: { ok: false, word: expect.stringContaining('额度用完') }, running: 2 },
    { name: 'codex', quota_group: 'codex', status: { ok: false, word: '未登录' }, running: 0 },
    { name: 'antigravity', quota_group: 'antigravity', status: { ok: false, word: '未安装' }, running: 0 },
    { name: 'api', quota_group: null, status: { ok: true }, running: 0 },
  ] });
  expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.details) }]);
  expect(refresh).not.toHaveBeenCalled();
});

it.each([{}, { refresh: true }])('默认和显式刷新都等实时采样落库再返回，保留刷新时间、重置时间与真实采样时间：%j', async args => {
  const f = await fixture(); f.sample();
  const freshAt = NOW.toISOString();
  const refresh = vi.fn(async () => { await Promise.resolve(); f.sample('brain:claude', 55, freshAt); });
  const result = await f.tool(refresh).execute('q', args);
  expect(refresh).toHaveBeenCalledOnce();
  expect(result.details).toMatchObject({ refresh: { requested: true, status: 'refreshed', completed_at: freshAt }, quotas: [{ id: 'claude', quotas: [{ left_pct: 45, read_at: freshAt, resets_at: RESET }] }] });
});

it('刷新读到额度回来了：同一次返回里工人就是可用，dispatch_task 的工人清单也跟着变；历史额度事件还在', async () => {
  const f = await fixture();
  const hitAt = '2026-12-13T11:30:00.000Z';
  f.ledger.db.prepare("INSERT INTO tickets(id,title,goal,status,mandate,created_at,updated_at) VALUES('t','t','g','ended','{}',?,?)").run(hitAt, hitAt);
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,worker,node_id,status,started_at,ended_at) VALUES('a','t','claude-code','mac','completed',?,?)").run('2026-12-13T11:00:00.000Z', hitAt);
  f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('a','worker_quota',?,?)").run(JSON.stringify({ raw: "You've hit your 5-hour limit", reset_text: null, message: '额度用完' }), hitAt);
  f.sample('brain:claude', 100, '2026-12-13T11:29:00.000Z');
  const dispatchLine = () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW);
    try {
      return present(present(taskTools({ status: { env: f.deps.env, apiModels: f.deps.apiModels }, ledger: f.ledger, writer: new MemoryWriter({ dataDir: f.dir, deviceId: 'mac', timezone: 'Asia/Shanghai' }), workers: f.live.workers,
        dataDir: f.dir, deviceId: 'mac', turnId: 'q', threadId: 'thr-main', wake() {}, updated() {} }).find(t => t.name === 'dispatch_task')).description.split('\n').find(l => l.startsWith('- claude-code：')));
    } finally { vi.useRealTimers(); }
  };
  const claude = async (args: object, quota?: () => Promise<void>) => present(((await f.tool(quota).execute('q', args)).details as { workers: { name: string; status: { ok: boolean; word: string } }[] }).workers.find(w => w.name === 'claude-code')).status;
  expect(await claude({ refresh: false })).toMatchObject({ ok: false, word: expect.stringContaining('额度用完') });
  expect(dispatchLine()).toContain('额度用完');
  expect(await claude({ refresh: true }, async () => { f.sample('brain:claude', 0, '2026-12-13T11:59:00.000Z'); })).toEqual({ ok: true, word: '可用' });
  expect(dispatchLine()).toContain('，可用，');
  expect(f.ledger.db.prepare("SELECT COUNT(*) n FROM worker_events WHERE kind='worker_quota'").get()).toEqual({ n: 1 });
});

it('刷新失败时仍返回现存额度和原采样时间，并明确原因；不把旧数据标为刚采样', async () => {
  const f = await fixture(); f.sample();
  const result = await f.tool(async () => { throw new Error('读取额度超时'); }).execute('q', {});
  expect(result.details).toMatchObject({ refresh: { requested: true, status: 'failed', error: '读取额度超时' }, quotas: [{ id: 'claude', quotas: [{ left_pct: 70, read_at: READ_AT, resets_at: RESET }] }] });
});

it('没有刷新接口和没有采样时明确不可刷新，额度为空；不捏造满额', async () => {
  const f = await fixture();
  expect((await f.tool().execute('q', {})).details).toMatchObject({ refresh: { requested: true, status: 'unavailable' }, quotas: [] });
});

it('参数在工具边界校验，错误参数不会触发刷新', async () => {
  const f = await fixture(); const refresh = vi.fn(async () => {});
  for (const args of [{ refresh: 'true' }, { refresh: 1 }, { other: true }]) await expect(f.tool(refresh).execute('q', args)).rejects.toThrow();
  expect(refresh).not.toHaveBeenCalled();
});

it('只有工人数据唤醒的只读轮也能查额度，派活前不因没有主人新消息而被挡', async () => {
  const f = await fixture();
  const brain = new ScriptedBrain('claude', input => input.blockTool('get_quota') ?? '能查额度');
  const yuan = new Yuan({ dataDir: f.dir, config: f.live.config, ledger: f.ledger,
    writer: new MemoryWriter({ dataDir: f.dir, deviceId: 'mac', timezone: 'Asia/Shanghai' }), env: f.deps.env,
    brains: { claude: brain }, toolFactories: [f.quotaTools(f.deps)], emit: () => {}, voiceModel: null });
  cleanups.push(() => yuan.close());
  yuan.chain.setChain(['claude']);
  f.ledger.db.prepare("INSERT INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES('w-1','worker','thr-main','tkt-1',?,?)").run(JSON.stringify({ kind: 'note', text: '结果待分配' }), NOW.toISOString());
  yuan.kick(); await yuan.settled();
  const input = present(brain.inputs[0]);
  expect(input.tools.some(t => t.name === 'get_quota')).toBe(true);
  expect(input.blockTool('get_quota')).toBeUndefined();
  expect(input.blockTool('dispatch_task')).toContain('只能查');
});
