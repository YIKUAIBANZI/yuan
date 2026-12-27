import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkerStart } from '@yuan/shared';
import type { BrainModel } from '../src/agent/brain/types.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { CODEX_CONFIG, CODEX_HOME_DIR, buildCodexEnv } from '../src/workers/codex.ts';
import { catalogCache, checkModelEffort, modelLine, type CatalogDeps, type Catalogs, type WorkerModelOption } from '../src/workers/models.ts';
import { chooseWorkerQuota } from '../src/ledger/worker-quota.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { fixture } from './m3-fixture.ts';
import { present, testWorkers, waitFor } from './helpers.ts';

const fakeCodex = fileURLToPath(new URL('./fake-codex-agent.ts', import.meta.url));
afterEach(() => vi.unstubAllEnvs());

const claudeModels: BrainModel[] = [
  { id: 'default', label: '账号默认', efforts: [] },
  { id: 'opus-x', label: 'Opus X', efforts: ['low', 'high', 'max'] },
  { id: 'haiku-x', label: 'Haiku X', efforts: [] },
];
const codexModels: BrainModel[] = [{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'medium', 'high'] }];
const registry = testWorkers({ claude: { adapter: 'claude-agent-acp', executable: 'claude' }, codex: { adapter: 'codex-acp', executable: 'bundled' }, sub: { adapter: 'yuan-agent', executable: 'bundled', model: 'flash' } as never, plain: { adapter: 'yuan-agent', executable: 'bundled', model: 'plain' } as never });
const deps = (lists: { claude?: () => Promise<BrainModel[]>; codex?: () => Promise<BrainModel[]> } = {}): CatalogDeps => ({
  brains: () => ({ claude: { listModels: lists.claude ?? (async () => claudeModels) }, codex: { listModels: lists.codex ?? (async () => codexModels) } }),
  apiModels: () => [{ id: 'flash', label: 'Flash', spec: { thinking: 'low' } }, { id: 'plain', label: 'Plain', spec: {} }] as never,
});

// ---- 模型表缓存 ----

it('手动刷新立即更新直连和派工目录，先发的旧请求晚到不覆盖', async () => {
  let resolve!: (rows: BrainModel[]) => void;
  const old = new Promise<BrainModel[]>(r => { resolve = r; });
  const catalogs = catalogCache(() => registry, deps({ claude: () => old }), 60_000);
  const pending = catalogs.load('claude');
  const added = { id: 'new', label: '新型号', efforts: ['high'] };
  catalogs.replace('claude', [added]);
  resolve(claudeModels);
  await pending;
  expect(catalogs.peek('claude')).toEqual([added]);
  expect(checkModelEffort(catalogs.peek('claude'), null, 'new', 'high')).toEqual({ ok: true });
});

it('模型表：peek 不等，失败的那家隔一段时间才再问，一家抛错不连累别家，load 等这一家', async () => {
  let clock = 1000; let claudeCalls = 0; let codexCalls = 0; let codexOk = false;
  const catalogs = catalogCache(() => registry, deps({
    claude: async () => { claudeCalls++; throw new Error('没登录'); },
    codex: async () => { codexCalls++; return codexOk ? codexModels : []; },
  }), 60_000, () => clock);
  // 第一次 peek 立刻返回空，不等后台去取。
  expect(catalogs.peek('claude')).toEqual([]);
  expect(catalogs.peek('codex')).toEqual([]);
  await catalogs.load('claude'); await catalogs.load('codex');
  expect([claudeCalls, codexCalls]).toEqual([1, 1]);
  // 间隔内反复看、反复 load，都不再去问。
  clock += 30_000;
  catalogs.peek('claude'); catalogs.peek('codex'); await catalogs.load('claude'); await catalogs.load('codex');
  expect([claudeCalls, codexCalls]).toEqual([1, 1]);
  // 过了间隔才再问；Codex 这回列出来了，Claude 那家抛错没有影响它。
  clock += 31_000; codexOk = true;
  await catalogs.load('claude'); await catalogs.load('codex');
  expect([claudeCalls, codexCalls]).toEqual([2, 2]);
  expect(catalogs.peek('codex')).toEqual([{ id: 'gpt-x', label: 'GPT X', efforts: ['low', 'medium', 'high'] }]);
  expect(catalogs.peek('claude')).toEqual([]);
  // 列出来的不再重问，哪怕过了很久。
  clock += 10 * 60_000;
  await catalogs.load('codex');
  expect(catalogs.peek('codex')).toHaveLength(1);
});

it('模型表：同一家同时问两次只取一次；账号默认那一项不列；子 agent 只有开了 thinking 的模型有档位', async () => {
  let calls = 0;
  const catalogs = catalogCache(() => registry, deps({ claude: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return claudeModels; } }), 60_000);
  await Promise.all([catalogs.load('claude'), catalogs.load('claude')]);
  expect(calls).toBe(1);
  expect(catalogs.peek('claude').map((m) => m.id)).toEqual(['opus-x', 'haiku-x']);
  expect(catalogs.peek('sub')).toEqual([{ id: 'flash', label: 'Flash', efforts: ['off', 'low', 'high'] }]);
  expect(catalogs.peek('plain')).toEqual([{ id: 'plain', label: 'Plain', efforts: [] }]);
  expect(catalogs.peek('不存在的工人')).toEqual([]);
});

const table: WorkerModelOption[] = [{ id: 'opus-x', label: 'Opus X', efforts: ['low', 'high'] }, { id: 'haiku-x', label: 'Haiku X', efforts: [] }];

it('点名核对：没有的模型、模型没有的档位被拒并列出可选；列不出来的不拦', () => {
  expect(checkModelEffort(table, null, 'opus-x', 'high')).toEqual({ ok: true });
  expect(checkModelEffort(table, null, 'nope')).toMatchObject({ ok: false, code: 'model_unknown', text: expect.stringContaining('opus-x（档位 low/high）、haiku-x') });
  expect(checkModelEffort(table, null, 'opus-x', 'max')).toMatchObject({ ok: false, code: 'effort_unknown', text: expect.stringContaining('low/high') });
  expect(checkModelEffort(table, null, 'haiku-x', 'low')).toMatchObject({ ok: false, code: 'effort_unknown', text: expect.stringContaining('不能调档位') });
  // 只点档位：按这个工人此刻在用的模型核对。
  expect(checkModelEffort(table, 'haiku-x', undefined, 'low')).toMatchObject({ ok: false, code: 'effort_unknown' });
  expect(checkModelEffort(table, 'opus-x', undefined, 'low')).toEqual({ ok: true });
  expect(checkModelEffort([], null, 'whatever', 'whatever')).toEqual({ ok: true });
  expect(modelLine(table)).toBe('模型可选：opus-x（档位 low/high）、haiku-x');
  expect(modelLine([])).toBe('');
});

// ---- 派工工具 ----

function toolbox(catalogs?: Catalogs) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-model-effort-'));
  mkdirSync(join(dir, 'config'), { recursive: true });
  const ledger = new Ledger(dir); const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const dispatch = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers: registry, dataDir: dir, deviceId: 'mac', turnId: 't1', threadId: 'thr-main', wake() {}, updated() {}, ...(catalogs && { catalogs }) }).find((t) => t.name === 'dispatch_task'));
  const call = async (args: object) => (await dispatch.execute('c', args)).details as { ok: boolean; code?: string; reason?: string; ticket_id?: string };
  const mandate = (id: string) => JSON.parse((ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(id) as { mandate: string }).mandate) as { model?: string; effort?: string };
  return { dispatch, call, mandate, ledger };
}
const base = { title: '调研', goal: '查一下' };

it('派工点名模型和档位：票的 mandate 里带着；没点名就没有这两个键', async () => {
  const catalogs = catalogCache(() => registry, deps(), 60_000); await catalogs.load('claude');
  const { call, mandate } = toolbox(catalogs);
  const named = await call({ ...base, worker: 'claude', model: 'opus-x', effort: 'high' });
  expect(named.ok).toBe(true);
  expect(mandate(present(named.ticket_id))).toMatchObject({ model: 'opus-x', effort: 'high' });
  const plain = await call({ ...base, title: '另一件', worker: 'claude' });
  expect(plain.ok).toBe(true);
  expect(mandate(present(plain.ticket_id))).not.toHaveProperty('model');
  expect(mandate(present(plain.ticket_id))).not.toHaveProperty('effort');
});

it('派工点名模型或档位但没点工人：拒，说明要同时点工人', async () => {
  const { call } = toolbox();
  expect(await call({ ...base, model: 'opus-x' })).toMatchObject({ ok: false, code: 'worker_required' });
  expect(await call({ ...base, effort: 'high' })).toMatchObject({ ok: false, code: 'worker_required' });
});

it('派工点了模型表里没有的模型或档位：拒，回话里列出这一家的可选', async () => {
  const catalogs = catalogCache(() => registry, deps(), 60_000); await catalogs.load('claude');
  const { call, ledger } = toolbox(catalogs);
  const badModel = await call({ ...base, worker: 'claude', model: 'gpt-x' });
  expect(badModel).toMatchObject({ ok: false, code: 'model_unknown' });
  expect(badModel.reason).toContain('opus-x（档位 low/high/max）');
  expect(badModel.reason).toContain('haiku-x');
  const badEffort = await call({ ...base, worker: 'claude', model: 'opus-x', effort: 'turbo' });
  expect(badEffort).toMatchObject({ ok: false, code: 'effort_unknown' });
  expect(badEffort.reason).toContain('low/high/max');
  expect(await call({ ...base, worker: 'claude', model: 'haiku-x', effort: 'low' })).toMatchObject({ ok: false, code: 'effort_unknown' });
  expect((ledger.db.prepare('SELECT count(*) n FROM tickets').get() as { n: number }).n).toBe(0);
});

it('模型表列不出来的那家：点名的模型和档位照样带进票里，派工说明里这一家不列模型可选', async () => {
  const catalogs = catalogCache(() => registry, deps({ claude: async () => [] }), 60_000); await catalogs.load('claude'); await catalogs.load('codex');
  const { call, mandate, dispatch } = toolbox(catalogs);
  const r = await call({ ...base, worker: 'claude', model: 'whatever', effort: 'whatever' });
  expect(r.ok).toBe(true);
  expect(mandate(present(r.ticket_id))).toMatchObject({ model: 'whatever', effort: 'whatever' });
  const line = (name: string) => dispatch.description.split('\n').find((l) => l.startsWith(`- ${name}：`)) ?? '';
  expect(line('claude')).not.toContain('模型可选');
  expect(line('codex')).toContain('模型可选：gpt-x（档位 low/medium/high）');
});

it('模型表后台取到之后，派工说明按工人列出模型和档位；没取到前不列', async () => {
  const catalogs = catalogCache(() => registry, deps(), 60_000);
  // 工具每轮重建，说明是建的时候现算的。
  const before = toolbox(catalogs).dispatch.description.split('\n');
  expect(before.find((l) => l.startsWith('- claude：'))).not.toContain('模型可选');
  await catalogs.load('claude'); await catalogs.load('codex');
  const { dispatch } = toolbox(catalogs);
  const line = (name: string) => dispatch.description.split('\n').find((l) => l.startsWith(`- ${name}：`)) ?? '';
  expect(line('claude')).toContain('模型可选：opus-x（档位 low/high/max）、haiku-x');
  expect(line('codex')).toContain('模型可选：gpt-x（档位 low/medium/high）');
  expect(line('sub')).toContain('flash（档位 off/low/high）');
});

// ---- Codex 启动配置 ----

it('Codex 启动配置：不点名档位是默认的 high；点名了就覆盖；模型也能点名', () => {
  const cfg = (model?: string, effort?: string) => JSON.parse(buildCodexEnv({ PATH: '/usr/bin' }, { binary: '/x/codex' } as never, '/h', {}, false, model ?? null, effort).CODEX_CONFIG ?? '') as Record<string, unknown>;
  expect(cfg()).toMatchObject({ model_reasoning_effort: 'high' });
  expect(cfg()).toEqual(CODEX_CONFIG);
  expect(cfg(undefined, 'low')).toMatchObject({ model_reasoning_effort: 'low' });
  expect(cfg('gpt-x', 'medium')).toMatchObject({ model: 'gpt-x', model_reasoning_effort: 'medium' });
});

// ---- 工人开工：Claude Code ----

type F = ReturnType<typeof fixture>;
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s) as Record<string, unknown>) : [];
const events = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT e.kind,e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? ORDER BY e.id').all(ticketId) as { kind: string; payload: string }[];
const assignments = (f: F, ticketId: string) => f.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? ORDER BY rowid').all(ticketId) as { worker: string; status: string; error: string | null }[];
const settled = (f: F, ticketId: string) => () => { const a = assignments(f, ticketId).at(-1); return !!a && !['queued', 'starting', 'running', 'stop_requested'].includes(a.status); };
const dispatch = (f: F, worker: string, key: string, named: { model?: string; effort?: string }) => new Tickets(f.ledger).dispatch(`dispatch:${key}`, { title: 'task', goal: 'goal', repo: f.repo, worker, threadId: 'thr-main', nodeId: 'mac', completion: [], ...named });
async function runOnly(f: F, ticketId: string) {
  const e = present(f.effects().find((x) => x.kind === 'start_assignment' && x.status === 'pending' && (JSON.parse(x.payload) as { ticketId?: string }).ticketId === ticketId));
  await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
}

it('Claude Code 工人：会话带着点名的模型和档位开工', async () => {
  const f = fixture('normal');
  const t = dispatch(f, 'fake', 'claude-named', { model: 'opus-x', effort: 'high' });
  await runOnly(f, t.id); await waitFor(settled(f, t.id), 15000);
  const options = present(lines(f.log).find((r) => r.kind === 'session_options')).options as { model?: string; effort?: string };
  expect(options).toMatchObject({ model: 'opus-x', effort: 'high' });
  expect(lines(f.log).some((r) => r.method === 'session/prompt')).toBe(true);
  expect(assignments(f, t.id).at(-1)?.status).toBe('completed');
});

it('Claude Code 工人：回读的档位和点名的不一致就不开工，没有任何提示词发出去', async () => {
  const f = fixture('bad-effort');
  const t = dispatch(f, 'fake', 'claude-bad-effort', { model: 'opus-x', effort: 'high' });
  await runOnly(f, t.id); await waitFor(settled(f, t.id), 15000);
  expect(assignments(f, t.id).at(-1)).toMatchObject({ status: 'failed' });
  expect(lines(f.log).some((r) => r.method === 'session/prompt')).toBe(false);
  expect(events(f, t.id).some((e) => e.kind === 'init_rejected')).toBe(true);
});

// ---- 工人开工：Codex ----

const login = (f: F) => { mkdirSync(join(f.d, CODEX_HOME_DIR), { mode: 0o700 }); writeFileSync(join(f.d, CODEX_HOME_DIR, 'auth.json'), '{}', { mode: 0o600 }); };
function setup(claudeScene = 'normal', codexScene = 'normal') {
  const box: { f?: F } = {};
  const f = fixture(claudeScene, (input: WorkerStart, adapter: AcpAdapter) => {
    if (input.adapter !== 'codex-acp') return adapter.start(input);
    const d = present(box.f).d;
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d, OPENAI_API_KEY: 'sk-fake', ANTHROPIC_API_KEY: 'fake', CODEX_HOME: '/Users/me/.codex', CLAUDE_CONFIG_DIR: '/x' }, command: { command: process.execPath, args: [fakeCodex, codexScene, join(d, 'codex.jsonl')] } }).start(input);
  });
  box.f = f;
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  f.workers.workers.codex = { adapter: 'codex-acp', executable: 'bundled' } as never;
  writeFileSync(join(f.d, 'config/workers.yaml'), JSON.stringify(f.workers));
  return { f, codexLog: join(f.d, 'codex.jsonl') };
}
const codexEnv = (log: string) => JSON.parse(((lines(log).find((r) => r.kind === 'env') as { env: Record<string, string> }).env.CODEX_CONFIG) ?? '') as Record<string, unknown>;
const effortSets = (log: string) => lines(log).filter((r) => r.method === 'session/set_config_option').map((r) => r.params as { configId: string; value: string }).filter((p) => p.configId === 'reasoning_effort');

it('Codex 工人：点名档位覆盖启动配置并设到会话上；不点名仍是 high、不去设', async () => {
  const { f, codexLog } = setup();
  const named = dispatch(f, 'codex', 'codex-named', { effort: 'low' });
  await runOnly(f, named.id); await waitFor(settled(f, named.id), 15000);
  expect(assignments(f, named.id).at(-1)?.status).toBe('completed');
  expect(codexEnv(codexLog)).toMatchObject({ model_reasoning_effort: 'low' });
  expect(effortSets(codexLog)).toEqual([{ sessionId: expect.anything(), configId: 'reasoning_effort', value: 'low' }].map((p) => expect.objectContaining({ configId: p.configId, value: p.value })));
});

it('Codex 工人：不点名时档位还是 high', async () => {
  const { f, codexLog } = setup();
  const t = dispatch(f, 'codex', 'codex-plain', {});
  await runOnly(f, t.id); await waitFor(settled(f, t.id), 15000);
  expect(codexEnv(codexLog)).toMatchObject({ model_reasoning_effort: 'high' });
  expect(effortSets(codexLog)).toEqual([]);
});

it.each([['bad-effort', '回读不一致'], ['effort-error', '设不上']])('Codex 工人：档位%s就不开工，没有提示词发出去', async (scene) => {
  const { f, codexLog } = setup('normal', scene);
  const t = dispatch(f, 'codex', `codex-${scene}`, { effort: 'medium' });
  await runOnly(f, t.id); await waitFor(settled(f, t.id), 15000);
  expect(assignments(f, t.id).at(-1)).toMatchObject({ status: 'failed' });
  expect(lines(codexLog).some((r) => r.method === 'session/prompt')).toBe(false);
});

it('额度用完换到别家工人：点名的模型和档位不跟过去', async () => {
  const { f, codexLog } = setup('quota', 'normal'); login(f);
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.model','opus-x','$.effort','max') WHERE id=?").run(f.ticket.id);
  await f.execute('start_assignment');
  await waitFor(() => listInbox(f.ledger).length > 0);
  const card = present(listInbox(f.ledger)[0]); await f.auth();
  chooseWorkerQuota(f.ledger, card.id, 'switch', 'codex', f.workers);
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'completed', 15000);
  const cfg = codexEnv(codexLog);
  expect(cfg).not.toHaveProperty('model');
  expect(cfg).toMatchObject({ model_reasoning_effort: 'high' });
  expect(effortSets(codexLog)).toEqual([]);
});
