import type { Ledger } from '../ledger/db.ts';
import { attentionMinutes, emptyAttention, type AttentionKind, type AttentionRaw } from '../episodes/weights.ts';

// 指标定义只在这里。from/to 是 ISO 时间，区间 [from, to)。
export type Metric = { key: string; label: string; unit: string; compute: (ledger: Ledger, from: string, to: string) => number | null };

const one = (l: Ledger, sql: string, ...p: unknown[]) => l.db.prepare(sql).get(...p) as Record<string, number> & { v: number };
const all = (l: Ledger, sql: string, ...p: unknown[]) => l.db.prepare(sql).all(...p) as Record<string, number | string | null>[];
const mean = (xs: number[]) => xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1;
  const hi = s[m] ?? 0;
  return s.length % 2 ? hi : ((s[m - 1] ?? 0) + hi) / 2;
}
const nz = (v: number | null) => v ?? 0;
// 最近秩：排好序取第 ceil(q·n) 个。
function quantile(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)] ?? null;
}
const intentMs = (q: number) => (l: Ledger, from: string, to: string) =>
  quantile(all(l, "SELECT duration_ms FROM model_calls WHERE role = 'intent' AND duration_ms IS NOT NULL AND at >= ? AND at < ?", from, to).map((r) => r.duration_ms as number), q);

// 区间内关闭的 episode 各自的注意力原始计数
function episodeRaws(l: Ledger, from: string, to: string): Map<string, AttentionRaw> {
  const raws = new Map<string, AttentionRaw>();
  for (const r of all(l, "SELECT id FROM episodes WHERE status != 'open' AND closed_at >= ? AND closed_at < ?", from, to)) raws.set(r.id as string, emptyAttention());
  for (const r of all(l, `SELECT a.episode_id AS id, a.kind AS kind, SUM(a.units) AS units FROM attention_events a JOIN episodes e ON e.id = a.episode_id
    WHERE e.status != 'open' AND e.closed_at >= ? AND e.closed_at < ? GROUP BY a.episode_id, a.kind`, from, to))
    (raws.get(r.id as string) ?? emptyAttention())[r.kind as AttentionKind] = r.units as number;
  return raws;
}
const rawCount = (kind: AttentionKind) => (l: Ledger, from: string, to: string) =>
  nz(one(l, 'SELECT SUM(units) AS v FROM attention_events WHERE kind = ? AND at >= ? AND at < ?', kind, from, to).v);
// 订阅 CLI 和按量 API 的首字差一个量级，混在一个中位数里看不出前台是不是变快了。
const brainTtft = (cli: boolean) => (l: Ledger, from: string, to: string) =>
  median(all(l, `SELECT ttft_ms FROM model_calls WHERE role = 'brain' AND ttft_ms IS NOT NULL AND provider ${cli ? '' : 'NOT '}IN ('claude', 'codex') AND at >= ? AND at < ?`, from, to)
    .map((r) => r.ttft_ms as number));
// 一轮贵是因为请求了很多次，还是每次请求的上下文本身大：两个分开看。
const brainColumn = (col: 'requests' | 'peak_input_tokens') => (l: Ledger, from: string, to: string) =>
  median(all(l, `SELECT ${col} AS v FROM model_calls WHERE role = 'brain' AND ${col} IS NOT NULL AND at >= ? AND at < ?`, from, to).map((r) => r.v as number));
const callSum = (col: string) => (l: Ledger, from: string, to: string) =>
  nz(one(l, `SELECT SUM(${col}) AS v FROM model_calls WHERE at >= ? AND at < ?`, from, to).v);

// 额度读数：每个 who×window 取区间内相邻读数的正增量之和（窗口重置的回落不计），各组相加；没有任何一组有两个读数就是未知。
function quotaUsed(l: Ledger, from: string, to: string): number | null {
  const rows = all(l, 'SELECT who, window, used_pct FROM quota_samples WHERE at >= ? AND at < ? ORDER BY who, window, at, id', from, to);
  let total = 0; let known = false; let prev = null as { key: string; pct: number } | null;
  for (const r of rows) {
    const key = `${r.who}\0${r.window}`; const pct = r.used_pct as number;
    if (prev?.key === key) { known = true; total += Math.max(0, pct - prev.pct); }
    prev = { key, pct };
  }
  return known ? total : null;
}

export const METRICS: Metric[] = [
  { key: 'episodes_closed', label: '关闭的 episode', unit: '个', compute: (l, f, t) => episodeRaws(l, f, t).size },
  { key: 'attention_min_mean', label: '每 episode 注意力（均值）', unit: '分钟', compute: (l, f, t) => mean([...episodeRaws(l, f, t).values()].map(attentionMinutes)) },
  { key: 'attention_min_median', label: '每 episode 注意力（中位数）', unit: '分钟', compute: (l, f, t) => median([...episodeRaws(l, f, t).values()].map(attentionMinutes)) },
  { key: 'owner_turns_mean', label: '每 episode 主人轮数', unit: '轮', compute: (l, f, t) => {
    const ids = [...episodeRaws(l, f, t).keys()];
    if (ids.length === 0) return null;
    const n = one(l, `SELECT COUNT(*) AS v FROM turns WHERE source = 'chat' AND episode_id IN (${ids.map(() => '?').join(',')})`, ...ids).v as number;
    return n / ids.length;
  } },
  { key: 'attention_type', label: '打字', unit: '字', compute: rawCount('type') },
  { key: 'attention_read', label: '阅读', unit: '字', compute: rawCount('read') },
  { key: 'attention_view', label: '看板阅读', unit: '字', compute: rawCount('view') },
  { key: 'attention_confirm', label: '确认', unit: '次', compute: rawCount('confirm') },
  { key: 'attention_switch', label: '被叫回', unit: '次', compute: rawCount('switch') },
  { key: 'attention_orphan_min', label: '无 episode 的注意力', unit: '分钟', compute: (l, f, t) => {
    const raw = emptyAttention();
    for (const r of all(l, 'SELECT kind, SUM(units) AS units FROM attention_events WHERE episode_id IS NULL AND at >= ? AND at < ? GROUP BY kind', f, t)) raw[r.kind as AttentionKind] = r.units as number;
    return attentionMinutes(raw);
  } },
  { key: 'calls', label: '模型调用', unit: '次', compute: (l, f, t) => one(l, 'SELECT COUNT(*) AS v FROM model_calls WHERE at >= ? AND at < ?', f, t).v },
  { key: 'input_tokens', label: '输入 token', unit: 'token', compute: callSum('input_tokens') },
  { key: 'output_tokens', label: '输出 token', unit: 'token', compute: callSum('output_tokens') },
  { key: 'cache_hit_rate', label: '缓存命中率', unit: '%', compute: (l, f, t) => {
    const r = one(l, 'SELECT SUM(cache_hit_tokens) AS hit, SUM(input_tokens) AS total FROM model_calls WHERE at >= ? AND at < ?', f, t);
    return r.total ? (r.hit as number) / r.total * 100 : null;
  } },
  { key: 'cost_usd', label: '花费合计（已知部分）', unit: '美元', compute: (l, f, t) => nz(one(l, 'SELECT SUM(cost_usd) AS v FROM model_calls WHERE at >= ? AND at < ?', f, t).v) },
  { key: 'cost_unknown_calls', label: '花费未知的调用', unit: '次', compute: (l, f, t) => one(l, 'SELECT COUNT(*) AS v FROM model_calls WHERE cost_usd IS NULL AND at >= ? AND at < ?', f, t).v },
  { key: 'ttft_median_ms', label: '首字时间（中位数）', unit: '毫秒', compute: (l, f, t) =>
    median(all(l, 'SELECT ttft_ms FROM model_calls WHERE ttft_ms IS NOT NULL AND at >= ? AND at < ?', f, t).map((r) => r.ttft_ms as number)) },
  { key: 'ttft_cli_median_ms', label: '首字时间·订阅 CLI（中位数）', unit: '毫秒', compute: brainTtft(true) },
  { key: 'ttft_api_median_ms', label: '首字时间·API（中位数）', unit: '毫秒', compute: brainTtft(false) },
  { key: 'requests_per_turn_median', label: '每轮模型请求（中位数）', unit: '次', compute: brainColumn('requests') },
  { key: 'peak_input_median', label: '单次请求上下文（中位数）', unit: 'token', compute: brainColumn('peak_input_tokens') },
  { key: 'intent_ms_p50', label: '意图判断耗时（p50）', unit: '毫秒', compute: intentMs(0.5) },
  { key: 'intent_ms_p95', label: '意图判断耗时（p95）', unit: '毫秒', compute: intentMs(0.95) },
  { key: 'tickets', label: '票', unit: '张', compute: (l, f, t) => one(l, 'SELECT COUNT(*) AS v FROM tickets WHERE created_at >= ? AND created_at < ?', f, t).v },
  // 续跑 = 同一张票有第二个 assignment（resume 会新建一个）。
  { key: 'first_pass_rate', label: '一次做对率', unit: '%', compute: (l, f, t) => {
    const r = one(l, `SELECT COUNT(*) AS total, SUM(t.outcome = 'done' AND (SELECT COUNT(*) FROM assignments a WHERE a.ticket_id = t.id AND a.cancel_kind IS NOT 'pause') <= 1) AS ok
      FROM tickets t WHERE t.outcome IS NOT NULL AND t.created_at >= ? AND t.created_at < ?`, f, t);
    return r.total ? (r.ok as number) / r.total * 100 : null;
  } },
  { key: 'quota_used_pct', label: '订阅额度消耗（各窗口合计）', unit: '百分点', compute: quotaUsed },
  // 沉默接受是关 episode 时代码补的，不算主人给了反应。
  { key: 'episode_signal_rate', label: '有反馈信号的 episode', unit: '%', compute: (l, f, t) => {
    const r = one(l, `SELECT COUNT(*) AS total, SUM(EXISTS (SELECT 1 FROM feedback x WHERE x.episode_id = e.id AND x.detail IS NOT 'silent')) AS hit
      FROM episodes e WHERE e.status != 'open' AND e.closed_at >= ? AND e.closed_at < ?`, f, t);
    return r.total ? (r.hit as number) / r.total * 100 : null;
  } },
  // 判成 done 的时刻取票的 updated_at（结束时写）。
  { key: 'false_done_rate', label: '判完成后被打回', unit: '%', compute: (l, f, t) => {
    const r = one(l, `SELECT COUNT(*) AS total, SUM(EXISTS (SELECT 1 FROM feedback x WHERE x.target_kind IN ('result','ticket') AND x.target_id = tk.id AND x.signal IN ('reject','reopen'))) AS hit
      FROM tickets tk WHERE tk.outcome = 'done' AND tk.updated_at >= ? AND tk.updated_at < ?`, f, t);
    return r.total ? (r.hit as number) / r.total * 100 : null;
  } },
];
