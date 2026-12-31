import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { CodexBrain } from '../src/agent/brain/codex.ts';
import { zeroUsage, type BrainTurn, type BrainTurnInput } from '../src/agent/brain/types.ts';
import { runReport } from '../src/cli/channels.ts';
import { yuanCommand } from '../src/command.ts';
import { Ledger } from '../src/ledger/db.ts';
import { recordCall } from '../src/metrics/calls.ts';
import { METRICS } from '../src/metrics/defs.ts';
import { formatReport } from '../src/metrics/report.ts';
import { createCore } from '../src/start.ts';
import { zonedTimestamp } from '../src/memory/archive.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fixture as workerFixture } from './m3-fixture.ts';
import { boardClient, present, saveConfig, testConfig, waitFor } from './helpers.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
type Call = { turn_id: string | null; episode_id: string | null; role: string; provider: string; model: string; input_tokens: number;
  cache_hit_tokens: number; cache_miss_tokens: number; output_tokens: number; cost_usd: number | null; at: string };
const calls = (l: Ledger) => l.db.prepare('SELECT * FROM model_calls ORDER BY id').all() as Call[];
const quotas = (l: Ledger) => l.db.prepare('SELECT who, window, used_pct, resets_at, ref FROM quota_samples ORDER BY id').all();
const sink = () => { const lines: string[] = []; return { write: (s: string) => lines.push(s), text: () => lines.join('') }; };
const RESET = new Date(1795000000 * 1000).toISOString();

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-metrics-wiring-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('DeepSeek 回一句：model_calls 一行，轮次/episode/token 对得上，成本等于手算，文件日志照写', async () => {
  const f = yuanFixture();
  // DeepSeek 的用量形状：命中/未命中分开报。
  f.fake.plan.push({ text: '好', usage: { prompt_tokens: 1576, completion_tokens: 2, total_tokens: 1578, prompt_cache_hit_tokens: 1408, prompt_cache_miss_tokens: 168 } });
  const e = f.say('在吗'); await f.yuan.settled();
  const turnId = `turn-${e.event_id}`;
  const episode = (f.ledger.db.prepare('SELECT episode_id FROM turns WHERE id=?').get(turnId) as { episode_id: string | null }).episode_id;
  const [row, ...rest] = calls(f.ledger);
  expect(rest).toEqual([]);
  expect(present(row)).toMatchObject({ turn_id: turnId, episode_id: episode, role: 'brain', provider: 'local', model: 'deepseek-flash',
    input_tokens: 1576, cache_hit_tokens: 1408, cache_miss_tokens: 168, output_tokens: 2 });
  expect(episode).not.toBeNull();
  // 手算：flash 高峰价 0.30 / 0.006 / 1.20 每百万；UTC 工作日 01–04、06–10 点是高峰，其余半价。
  const at = new Date(present(row).at); const h = at.getUTCHours(); const weekday = at.getUTCDay() >= 1 && at.getUTCDay() <= 5;
  const full = (168 * 0.30 + 1408 * 0.006 + 2 * 1.20) / 1e6;
  expect(present(row).cost_usd).toBeCloseTo(weekday && ((h >= 1 && h < 4) || (h >= 6 && h < 10)) ? full : full / 2, 12);
  const log = readFileSync(join(f.dataDir, 'logs', `core-${zonedTimestamp(at, f.config.timezone).slice(0, 10)}.log`), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(log.find((l) => l.turn_id === turnId)).toMatchObject({ provider: 'local', model: 'deepseek-flash', input_tokens: 1576, cache_hit_tokens: 1408, output_tokens: 2 });
});

it('DeepSeek 一轮先查后答两次请求：requests = 2、peak = 较大那次的输入', async () => {
  const f = yuanFixture();
  const usage = (miss: number, hit: number) => ({ prompt_tokens: miss + hit, completion_tokens: 2, total_tokens: miss + hit + 2, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss });
  f.fake.plan.push({ toolCalls: [{ name: 'recall', arguments: { query: '上周' } }], usage: usage(300, 1700) }, { text: '查过了', usage: usage(100, 1400) });
  f.say('上周说了啥'); await f.yuan.settled();
  expect(f.ledger.db.prepare('SELECT requests, peak_input_tokens FROM model_calls').all()).toEqual([{ requests: 2, peak_input_tokens: 2000 }]);
  // 两次请求的用量加在一行里，不是只记最后一次。
  expect(f.ledger.db.prepare('SELECT input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens FROM model_calls').get()).toEqual({ input_tokens: 3500, cache_hit_tokens: 3100, cache_miss_tokens: 400, output_tokens: 4 });
});

it('没定价的模型：成本 null，行照记', async () => {
  const f = yuanFixture();
  present(f.config.models.router).model = 'mystery-model';
  f.fake.plan.push({ text: '好' });
  f.say('在吗'); await f.yuan.settled();
  expect(calls(f.ledger)).toMatchObject([{ model: 'mystery-model', cost_usd: null }]);
});

// 带用量和额度读数的 CLI 大脑替身。
class MeteredBrain extends ScriptedBrain {
  quota = [{ window: 'five_hour', windowMins: 300, usedPct: 42, resetsAt: RESET }];
  override startTurn(input: BrainTurnInput): BrainTurn {
    const t = super.startTurn(input);
    return { ...t, done: t.done.then((r) => ({ ...r, usage: { ...zeroUsage(), input: 10, cacheRead: 3, cacheWrite: 2, output: 5, totalTokens: 20 }, quota: this.quota })) };
  }
}

it('CLI 大脑回一句：一行、成本 null、token 照记；报了额度就记 brain:<家>，没报不记', async () => {
  const claude = new MeteredBrain('claude', () => '好');
  const f = yuanFixture({ brains: { claude } });
  f.yuan.chain.setChain(['claude', 'deepseek']);
  const e = f.say('在吗'); await f.yuan.settled();
  const turnId = `turn-${e.event_id}`;
  expect(calls(f.ledger)).toMatchObject([{ turn_id: turnId, role: 'brain', provider: 'claude', input_tokens: 15, cache_hit_tokens: 3, cache_miss_tokens: 10, output_tokens: 5, cost_usd: null }]);
  expect(quotas(f.ledger)).toEqual([{ who: 'brain:claude', window: 'five_hour', used_pct: 42, resets_at: RESET, ref: turnId }]);
  expect(f.ledger.db.prepare('SELECT window_mins FROM quota_samples').all()).toEqual([{ window_mins: 300 }]);
  claude.quota = [];
  f.say('再来'); await f.yuan.settled();
  expect(calls(f.ledger)).toHaveLength(2);
  expect(quotas(f.ledger)).toHaveLength(1);
});

const brainInput = (): BrainTurnInput => ({ channel: 'web', turnId: 't1', prompt: { stable: '', memory: '', summary: '', turn: '背景', system: '背景' }, history: [], pending: [{ id: 'u1', role: 'user', text: '在吗', at: 1, seq: 1 }],
  tools: [], blockTool: () => undefined, model: 'fake-model', effort: 'low', onEvent: () => {} });

it('Claude / Codex 大脑协议里的额度事件转成读数；不发就没有', async () => {
  const ledger = new Ledger(dir);
  const env = { PATH: process.env.PATH, HOME: dir };
  const fakes = { claude: fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url)), codex: fileURLToPath(new URL('./fakes/fake-codex.mjs', import.meta.url)) };
  const run = async (kind: 'claude' | 'codex', scenario: string) => {
    const options = { dataDir: join(dir, scenario), db: ledger.db, env, bin: [process.execPath, fakes[kind], `--scenario=${scenario}`, `--log-dir=${join(dir, scenario)}`] };
    mkdirSync(options.dataDir, { recursive: true });
    const brain = kind === 'claude' ? new ClaudeCodeBrain(options) : new CodexBrain(options);
    try { return await brain.startTurn(brainInput()).done; } finally { await brain.close(); }
  };
  const claude = await run('claude', 'quota');
  expect(claude.status).toBe('finished');
  expect(claude.quota).toEqual([{ window: 'five_hour', windowMins: 300, usedPct: 42, resetsAt: RESET }]);
  expect(claude.usage).toMatchObject({ input: 4, output: 2, cacheRead: 1, cacheWrite: 1 });
  expect((await run('claude', 'normal')).quota).toEqual([]);
  const codex = await run('codex', 'quota');
  expect(codex.status).toBe('finished');
  expect(codex.quota).toEqual([{ window: 'primary', windowMins: 300, usedPct: 30, resetsAt: RESET }, { window: 'secondary', windowMins: 10080, usedPct: 5, resetsAt: null }]);
  expect((await run('codex', 'normal')).quota).toEqual([]);
  ledger.close();
});

type W = ReturnType<typeof workerFixture>;
async function runTicket(f: W) {
  const e = present(f.effects().find((x) => x.kind === 'start_assignment' && x.status === 'pending'));
  await f.runner.execute(e);
  await waitFor(() => { const a = f.ledger.db.prepare('SELECT status FROM assignments WHERE ticket_id=? ORDER BY rowid DESC').get(f.ticket.id) as { status: string } | undefined;
    return !!a && !['queued', 'starting', 'running', 'stop_requested'].includes(a.status); }, 15000);
}
const ticketUsage = (f: W) => (f.ledger.db.prepare('SELECT usage FROM tickets WHERE id=?').get(f.ticket.id) as { usage: string | null }).usage;
const usageEvents = (f: W) => (f.ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='usage' ORDER BY id").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as object);

it('工人报分项用量：tickets.usage 是各轮之和（同一 result 重推只算一次），usage 事件仍带 tokens；额度读数按工人名记', async () => {
  const f = workerFixture('metered');
  await runTicket(f);
  expect(JSON.parse(present(ticketUsage(f)))).toEqual({ input: 200, cache_read: 1800, cache_write: 100, output: 60, total: 2160 });
  expect(usageEvents(f).map((u) => (u as { tokens: number }).tokens)).toEqual([1100, 1060]);
  expect(quotas(f.ledger)).toEqual([{ who: 'fake', window: 'seven_day', used_pct: 37, resets_at: RESET, ref: f.ticket.id }]);
});

it('工人没报用量和额度：tickets.usage 是 null，不估算；额度一行不记', async () => {
  const f = workerFixture('normal');
  await runTicket(f);
  expect(ticketUsage(f)).toBeNull();
  expect(usageEvents(f)).toEqual([]);
  expect(quotas(f.ledger)).toEqual([]);
});

function coreDir() {
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(dir, config);
}
const row = (at: string) => ({ turn_id: null, episode_id: null, role: 'brain' as const, provider: 'local', model: 'deepseek-flash', attempt: 1,
  input_tokens: 100, cache_hit_tokens: 60, cache_miss_tokens: 40, output_tokens: 10, ttft_ms: 50, duration_ms: 80, stop_reason: 'stop', error_status: null, at });

it('GET /api/metrics 的 key 正好是 defs.ts 那一套；yuan report --week 打出同样的数；core 没开就说没开', async () => {
  coreDir();
  const now = new Date();
  const seed = new Ledger(dir);
  recordCall(seed, row(new Date(now.getTime() - 86_400_000).toISOString()));
  recordCall(seed, row(new Date(now.getTime() - 3_600_000).toISOString()));
  seed.close();
  const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {} });
  try {
    const client = await boardClient(dir, core.port);
    const from = new Date(now.getTime() - 7 * 86_400_000).toISOString(); const to = now.toISOString();
    const res = await client(`/api/metrics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { from: string; to: string; metrics: { key: string; label: string; unit: string; value: number | null }[] };
    expect(body.metrics.map((m) => m.key)).toEqual(METRICS.map((m) => m.key));
    expect(body.metrics.find((m) => m.key === 'calls')?.value).toBe(2);
    expect(body.metrics.find((m) => m.key === 'quota_used_pct')?.value).toBeNull();
    expect((await client(`/api/metrics?from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`)).status).toBe(400);
    expect((await client('/api/metrics?from=yesterday&to=today')).status).toBe(400);
    expect((await fetch(`http://yuan.localhost:${core.port}/api/metrics?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)).status).toBe(401);

    const out = sink(); const err = sink();
    expect(await runReport({ dataDir: dir, port: core.port, now, out, err })).toBe(0);
    expect(err.text()).toBe('');
    // 起止时间按主人的时区、到分钟；下面的数和接口一样。
    const [head, ...rest] = out.text().split('\n');
    expect(head).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(rest.join('\n')).toBe(`${formatReport(Object.fromEntries(body.metrics.map((m) => [m.key, m.value])))}\n`);
    expect(out.text()).toContain('模型调用：2 次');
  } finally { await core.close(); }
  const probe = createServer(); await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const closed = (probe.address() as AddressInfo).port; await new Promise((r) => probe.close(r));
  const err = sink();
  expect(await runReport({ dataDir: dir, port: closed, out: sink(), err })).toBe(1);
  expect(err.text()).toBe(`core 没在跑，先 ${yuanCommand(dir, 'start')}\n`);
});

it('每日一拍：假时钟过一天，汇总出昨天的 metrics_daily，超过 400 天的调用被清', async () => {
  coreDir();
  const seed = new Ledger(dir);
  recordCall(seed, row('2026-11-10T03:00:00.000Z')); // 东八区 11-10
  recordCall(seed, row('2025-10-06T12:00:00.000Z')); // 11-10 那拍还在 400 天内，11-11 那拍就过了
  seed.close();
  let clock = new Date('2026-11-10T04:00:00.000Z');
  const core = await createCore({ dataDir: dir, env: {}, port: 0, output: () => {}, now: () => clock, dailyIntervalMs: 20 });
  const read = new Ledger(dir);
  try {
    const daily = (day: string) => Object.fromEntries((read.db.prepare('SELECT metric, value FROM metrics_daily WHERE day=?').all(day) as { metric: string; value: number }[]).map((r) => [r.metric, r.value]));
    expect(daily('2026-11-09')).toMatchObject({ calls: 0 });
    expect(daily('2026-11-10')).toEqual({});
    expect(calls(read)).toHaveLength(2);
    clock = new Date('2026-11-11T04:00:00.000Z');
    await waitFor(() => daily('2026-11-10').calls === 1);
    expect(daily('2026-11-10')).toMatchObject({ calls: 1, input_tokens: 100, output_tokens: 10, cache_hit_rate: 60 });
    expect(calls(read).map((c) => c.at)).toEqual(['2026-11-10T03:00:00.000Z']);
  } finally { read.close(); await core.close(); }
});
