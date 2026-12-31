import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { pruneCalls, quotaSample, recordCall, workerUsage, type CallRow } from '../src/metrics/calls.ts';
import { METRICS } from '../src/metrics/defs.ts';
import { formatReport, report, rollupDay } from '../src/metrics/report.ts';

let dataDir: string;
let ledger: Ledger;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'yuan-metrics-')); ledger = new Ledger(dataDir); });
afterEach(() => { ledger.close(); rmSync(dataDir, { recursive: true, force: true }); });

const FROM = new Date('2026-11-01T00:00:00Z'); const TO = new Date('2026-11-08T00:00:00Z');
const call = (over: Partial<CallRow> = {}): CallRow => ({
  turn_id: 't1', episode_id: null, role: 'brain', provider: 'deepseek', model: 'deepseek-flash', attempt: 1,
  input_tokens: 1000, cache_hit_tokens: 800, cache_miss_tokens: 200, output_tokens: 100, ttft_ms: 300, duration_ms: 900,
  stop_reason: 'stop', error_status: null, at: '2026-11-02T00:00:00Z', ...over,
});
const costs = () => (ledger.db.prepare('SELECT cost_usd FROM model_calls ORDER BY id').all() as { cost_usd: number | null }[]).map((r) => r.cost_usd);

it('一次调用一行；有价格的按手算，没价格或订阅制是 null', () => {
  recordCall(ledger, call({ at: '2026-11-02T02:00:00Z' }));   // 周一北京 10 点，高峰价
  recordCall(ledger, call({ model: 'unknown-model' }));
  recordCall(ledger, call({ provider: 'claude', model: 'deepseek-flash' }));
  expect(ledger.db.prepare('SELECT COUNT(*) AS n FROM model_calls').get()).toEqual({ n: 3 });
  const [priced, noPrice, subscription] = costs();
  expect(priced).toBeCloseTo((200 * 0.30 + 800 * 0.006 + 100 * 1.20) / 1e6, 12);
  expect(noPrice).toBeNull();
  expect(subscription).toBeNull();
});

it('工人没报用量存 null，报了原样存', () => {
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('k1','a','a','done','m','2026-11-02T00:00:00Z','2026-11-02T00:00:00Z')").run();
  const usage = () => (ledger.db.prepare("SELECT usage FROM tickets WHERE id='k1'").get() as { usage: string | null }).usage;
  workerUsage(ledger, 'k1', null);
  expect(usage()).toBeNull();
  workerUsage(ledger, 'k1', { input: 5, output: 7 });
  expect(JSON.parse(usage() ?? "null")).toEqual({ input: 5, output: 7 });
});

it('额度读数首尾差进报表，没读数是 null', () => {
  expect(report(ledger, FROM, TO).quota_used_pct).toBeNull();
  quotaSample(ledger, { who: 'claude-code', window: '5h', usedPct: 10, resetsAt: null, ref: 'k1', at: '2026-11-02T00:00:00Z' });
  expect(report(ledger, FROM, TO).quota_used_pct).toBeNull();
  quotaSample(ledger, { who: 'claude-code', window: '5h', usedPct: 14.5, resetsAt: '2026-11-02T05:00:00Z', ref: 'k1', at: '2026-11-02T01:00:00Z' });
  expect(report(ledger, FROM, TO).quota_used_pct).toBeCloseTo(4.5);
  expect(formatReport(report(ledger, FROM, TO))).toContain('订阅额度消耗（各窗口合计）：4.5 百分点');
});

it('报表键和 defs 一致，注意力分钟和手算一致', () => {
  const ep = ledger.db.prepare("INSERT INTO episodes (id,title,status,opened_at,closed_at,first_inbound) VALUES (?,?, 'accepted','2026-11-02T00:00:00Z',?, 'x')");
  ep.run('e1', 'a', '2026-11-03T00:00:00Z'); ep.run('e2', 'b', '2026-11-04T00:00:00Z');
  const att = ledger.db.prepare("INSERT INTO attention_events (episode_id,kind,units,via,at) VALUES (?,?,?,'web','2026-11-03T00:00:00Z')");
  att.run('e1', 'type', 60); att.run('e1', 'confirm', 2);   // 1 + 0.5 = 1.5
  att.run('e2', 'read', 400); att.run('e2', 'switch', 1);   // 1 + 1 = 2
  att.run(null, 'confirm', 4);                               // 1
  ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at,episode_id) VALUES ('u1','web','chat','replied','2026-11-03T00:00:00Z','e1'),('u2','web','chat','replied','2026-11-03T00:00:00Z','e1'),('u3','web','chat','replied','2026-11-03T00:00:00Z','e2')").run();
  recordCall(ledger, call()); recordCall(ledger, call({ model: 'x', ttft_ms: 500 }));
  const r = report(ledger, FROM, TO);
  expect(Object.keys(r)).toEqual(METRICS.map((m) => m.key));
  expect(r.episodes_closed).toBe(2);
  expect(r.attention_min_mean).toBeCloseTo(1.75);
  expect(r.attention_min_median).toBeCloseTo(1.75);
  expect(r.owner_turns_mean).toBe(1.5);
  expect(r.attention_orphan_min).toBeCloseTo(1);
  expect(r.calls).toBe(2);
  expect(r.cache_hit_rate).toBeCloseTo(80);
  expect(r.cost_unknown_calls).toBe(1);
  expect(r.ttft_median_ms).toBe(400);
});

it('首字时间按订阅 CLI 和 API 分开算，只算前台大脑', () => {
  expect(report(ledger, FROM, TO).ttft_cli_median_ms).toBeNull();
  for (const [provider, ttft_ms] of [['claude', 9000], ['codex', 15000], ['claude', 12000], ['claude', null]] as const) recordCall(ledger, call({ provider, model: 'm', ttft_ms }));
  for (const ttft_ms of [300, 500]) recordCall(ledger, call({ ttft_ms }));
  recordCall(ledger, call({ role: 'intent', provider: 'claude', ttft_ms: 1 }));
  recordCall(ledger, call({ role: 'intent', ttft_ms: 99999 }));
  recordCall(ledger, call({ provider: 'claude', ttft_ms: 1, at: '2026-11-09T00:00:00Z' }));
  const r = report(ledger, FROM, TO);
  expect(r.ttft_cli_median_ms).toBe(12000);   // 9000、12000、15000
  expect(r.ttft_api_median_ms).toBe(400);     // 300、500
  expect(formatReport(r)).toContain('首字时间·订阅 CLI（中位数）');
});

it('每轮请求次数和单次请求上下文：只算前台大脑、列非空的行，中位数和手算一致', () => {
  expect(report(ledger, FROM, TO).requests_per_turn_median).toBeNull();
  for (const [requests, peak_input_tokens] of [[1, 40000], [7, 150000], [3, 90000], [null, null]] as const) recordCall(ledger, call({ provider: 'claude', requests, peak_input_tokens }));
  recordCall(ledger, call({ role: 'intent', requests: 50, peak_input_tokens: 1 }));
  recordCall(ledger, call({ requests: 99, peak_input_tokens: 999999, at: '2026-11-09T00:00:00Z' }));
  const row = ledger.db.prepare('SELECT requests, peak_input_tokens FROM model_calls WHERE id = 2').get();
  expect(row).toEqual({ requests: 7, peak_input_tokens: 150000 });
  const r = report(ledger, FROM, TO);
  expect(r.requests_per_turn_median).toBe(3);      // 1、3、7
  expect(r.peak_input_median).toBe(90000);         // 40000、90000、150000
  expect(formatReport(r)).toContain('每轮模型请求（中位数）：3 次');
  expect(formatReport(r)).toContain('单次请求上下文（中位数）：90000 token');
});

it('一次做对率：done 且只有一个 assignment', () => {
  const t = ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,?,?,?,'2026-11-02T00:00:00Z','2026-11-02T00:00:00Z')");
  const a = ledger.db.prepare("INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES (?,?,'w','n','completed')");
  t.run('k1', 'a', 'a', 'done', 'done', 'm'); a.run('a1', 'k1');
  t.run('k2', 'a', 'a', 'done', 'done', 'm'); a.run('a2', 'k2'); a.run('a3', 'k2');
  t.run('k3', 'a', 'a', 'done', 'failed', 'm'); a.run('a4', 'k3');
  t.run('k4', 'a', 'a', 'running', null, 'm');
  const r = report(ledger, FROM, TO);
  expect(r.tickets).toBe(4);
  expect(r.first_pass_rate).toBeCloseTo(100 / 3);
});

it('pruneCalls 只留 400 天内；rollupDay 重跑不重复', () => {
  const now = new Date('2026-11-25T00:00:00Z');
  recordCall(ledger, call({ at: '2025-10-01T00:00:00Z' }));
  recordCall(ledger, call({ at: '2025-11-01T00:00:00Z' }));
  expect(pruneCalls(ledger, now)).toBe(1);
  expect(ledger.db.prepare('SELECT at FROM model_calls').all()).toEqual([{ at: '2025-11-01T00:00:00Z' }]);

  recordCall(ledger, call({ at: '2026-11-02T03:00:00+08:00' }));
  rollupDay(ledger, '2026-11-02', 'Asia/Shanghai'); rollupDay(ledger, '2026-11-02', 'Asia/Shanghai');
  const row = (m: string) => ledger.db.prepare("SELECT value FROM metrics_daily WHERE day='2026-11-02' AND metric=?").all(m);
  expect(row('calls')).toEqual([{ value: 1 }]);
  expect(row('quota_used_pct')).toEqual([]);
});
