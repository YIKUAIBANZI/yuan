import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { UsageRangeId } from '@yuan/shared';
import { watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import type { SettingsDeps } from '../src/settings/http.ts';
import type { Live } from '../src/settings/store.ts';
import { usageView, usedToday } from '../src/settings/usage.ts';
import { testConfig, testWorkers } from './helpers.ts';

let dir: string; let ledger: Ledger; let deps: SettingsDeps;
const tz = 'Asia/Shanghai';
// 固定的「现在」：本地 2026-12-02 20:30。
const NOW = new Date('2026-12-02T12:30:00Z');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-usage-calendar-'));
  const config = testConfig(dir, 'http://127.0.0.1:1'); config.timezone = tz;
  ledger = new Ledger(dir);
  const live: Live = { config, workers: testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }), watchdog: watchdogSchema.parse({}) };
  deps = { dataDir: dir, ledger, live, env: {}, emit: () => {}, apiModels: () => [] } as unknown as SettingsDeps;
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const call = (provider: string, tokens: number, when: string) =>
  ledger.db.prepare(`INSERT INTO model_calls (role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, at)
    VALUES ('brain', ?, 'm', 1, ?, 0, ?, 0, ?)`).run(provider, tokens, tokens, when);
const split = (input: number) => ({ input, cache_read: 0, cache_write: 0, output: 0 });
let n = 0;
/** 一张票：total 是票上记的总数，updated 是它最后更新的时刻，reports 是工人一次次报上来的用量。 */
function ticket(worker: string, total: number, updated: string, reports: [string, number][] = [], status = 'ended') {
  const id = `tkt-${++n}`;
  ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,mandate,usage,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, 't', 'g', status, '{}', JSON.stringify({ ...split(total), total }), updated, updated);
  ledger.db.prepare('INSERT INTO assignments (id,ticket_id,worker,node_id,status) VALUES (?,?,?,?,?)').run(`a-${n}`, id, worker, 'mac', 'ended');
  for (const [at, tokens] of reports) ledger.db.prepare("INSERT INTO worker_events (assignment_id, kind, payload, at) VALUES (?, 'usage', ?, ?)").run(`a-${n}`, JSON.stringify(split(tokens)), at);
}
const view = (range: UsageRangeId = '7d', day?: string) => usageView(deps, { range, day }, NOW);
/** 日历里每家用过的那些天：日期 → 词元。 */
const cells = () => {
  const { days, families } = view().calendar;
  return Object.fromEntries(families.map((f) => [f.id, Object.fromEntries(f.points.flatMap((p, i) => p.tokens > 0 ? [[days[i] as string, p.tokens]] : []))]));
};
/** 那一天用过的钟点：[几点, 词元]。 */
const hours = (day: string) => view('7d', day).families.flatMap((f) => (f.hours ?? []).flatMap((p, h) => p.tokens > 0 ? [[h, p.tokens]] : []));

it('一张票跨两天上报：记在各次上报的那天和钟点，任务还是 1 个', () => {
  ticket('codex', 300, '2026-12-02T12:00:00Z', [['2026-12-01T02:00:00Z', 100], ['2026-12-02T03:00:00Z', 200]]);
  expect(cells()).toEqual({ codex: { '2026-12-01': 100, '2026-12-02': 200 } });
  expect([hours('2026-12-01'), hours('2026-12-02')]).toEqual([[[10, 100]], [[11, 200]]]);
  const u = view();
  expect(u.total).toMatchObject({ tokens: 300, tickets: 1 });
  expect(u.families).toMatchObject([{ id: 'codex', tokens: 300, tickets: 1 }]);
});

it('上报加起来不到票上的总数：差的那些记在票最后更新的时刻', () => {
  ticket('codex', 500, '2026-12-02T12:00:00Z', [['2026-12-01T02:00:00Z', 100]]);
  expect([hours('2026-12-01'), hours('2026-12-02')]).toEqual([[[10, 100]], [[20, 400]]]);
  expect(view().total.tokens).toBe(500);
});

it('上报加起来超过票上的总数：整张按票上的数记在最后更新的时刻', () => {
  ticket('codex', 250, '2026-12-02T12:00:00Z', [['2026-12-01T02:00:00Z', 200], ['2026-12-01T03:00:00Z', 200]]);
  expect(cells()).toEqual({ codex: { '2026-12-02': 250 } });
  expect(hours('2026-12-02')).toEqual([[20, 250]]);
  expect(view().total.tokens).toBe(250);
});

it('还在跑的票：上次更新是几天前，今天报的用量也算进今天', () => {
  ticket('codex', 700, '2026-11-29T02:00:00Z', [['2026-12-02T03:00:00Z', 700]], 'running');
  expect(usedToday(ledger, tz, NOW)).toBe(700);
  expect(cells()).toEqual({ codex: { '2026-12-02': 700 } });
  expect(hours('2026-12-02')).toEqual([[11, 700]]);
});

it('按配置的时区切天和钟点', () => {
  call('claude', 100, '2026-12-01T15:30:00Z'); // 本地 12-01 23:30
  call('claude', 200, '2026-12-01T16:30:00Z'); // 本地 12-02 00:30
  expect(cells()).toEqual({ claude: { '2026-12-01': 100, '2026-12-02': 200 } });
  expect([hours('2026-12-01'), hours('2026-12-02')]).toEqual([[[23, 100]], [[0, 200]]]);
});

it('日历周一对齐、最后一天是今天：7、30、90 天都是 14 周，1 年是 53 周', () => {
  // 2026-12-02 是周三；8 月 31 日和 2025 年 12 月 1 日是周一。
  for (const range of ['7d', '30d', '90d'] as const) {
    const { days } = view(range).calendar;
    expect([days.length, days[0], days.at(-1)], range).toEqual([94, '2026-08-31', '2026-12-02']);
  }
  const { days } = view('1y').calendar;
  expect([days.length, days[0], days.at(-1)]).toEqual([367, '2025-12-01', '2026-12-02']);
});

it('日历最后 7 天加起来等于 7 天那档的合计', () => {
  call('claude', 100, '2026-12-02T02:00:00Z');
  call('codex', 200, '2026-11-26T02:00:00Z');
  call('claude', 400, '2026-11-25T02:00:00Z');
  const u = view('7d');
  expect(u.total.tokens).toBe(300);
  expect(u.calendar.families.flatMap((f) => f.points.slice(-7)).reduce((s, p) => s + p.tokens, 0)).toBe(300);
});

it('记录不到 90 天没有 1 年这一档，满 90 天才有', () => {
  expect(view().calendar).toMatchObject({ since: null, families: [] });
  call('claude', 100, '2026-09-04T02:00:00Z');
  expect(view().calendar.since).toBe('2026-09-04');
  expect(view().ranges.map((r) => r.id)).toEqual(['7d', '30d', '90d']);
  call('claude', 100, '2026-09-03T02:00:00Z');
  expect(view().ranges.map((r) => [r.id, r.label])).toEqual([['7d', '7 天'], ['30d', '30 天'], ['90d', '90 天'], ['1y', '1 年']]);
});

it('同一家在日历和选中那段是同一个颜色', () => {
  for (const [i, family] of ['claude', 'codex', 'deepseek', 'zeta', 'local'].entries()) call(family, 100 + i, '2026-12-02T02:00:00Z');
  // 只在 7 天以外、90 天以内出现过的家也占着号。
  call('anthropic', 100, '2026-11-01T02:00:00Z');
  const u = view();
  const page = new Map(u.families.map((f) => [f.id, f.tone]));
  const shared = u.calendar.families.filter((f) => page.has(f.id));
  expect(shared).toHaveLength(5);
  for (const f of shared) expect(f.tone, f.id).toBe(page.get(f.id));
});

it('常见几家颜色固定，从登记处装的 Antigravity 也算这一家', () => {
  for (const p of ['codex', 'claude', 'antigravity-acp', 'deepseek', 'opencode', 'aaa']) call(p, 10, '2026-12-02T01:00:00Z');
  expect(Object.fromEntries(view().calendar.families.map((f) => [f.id, f.tone]))).toEqual({ codex: 0, claude: 1, 'antigravity-acp': 2, deepseek: 3, opencode: 4, aaa: 5 });
});
