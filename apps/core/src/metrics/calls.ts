import type { Ledger } from '../ledger/db.ts';
import { costUsd } from './prices.ts';

export type CallRow = {
  turn_id: string | null; episode_id: string | null; role: Role; provider: string; model: string; attempt: number;
  input_tokens: number; cache_hit_tokens: number; cache_miss_tokens: number; output_tokens: number;
  ttft_ms: number | null; duration_ms: number | null; stop_reason: string | null; error_status: number | null;
  /** 只有前台大脑记。 */
  requests?: number | null; peak_input_tokens?: number | null;
  at?: string;
};

// 用量日历要画满 53 周，多留一个月。
export const CALL_KEEP_DAYS = 400;

// model_calls.role 的全部取值：主循环是 brain，其余按用途命名。
export const ROLES = {
  retryPlan: 'retry_plan', brain: 'brain', consolidate: 'consolidate', skillReview: 'skill_review', delegate: 'delegate', intent: 'intent', compact: 'compact', repoNotes: 'repo_notes', testEdits: 'test_edits', judge: 'judge', ack: 'ack', recents: 'recents',
  taste: 'taste', skillCandidates: 'skill_candidates', improve: 'improve', suggest: 'suggest', pulse: 'pulse', notice: 'notice', activity: 'activity', pastWords: 'past_words',
} as const;
export type Role = typeof ROLES[keyof typeof ROLES];

export function recordCall(ledger: Ledger, row: CallRow): void {
  const at = row.at ?? new Date().toISOString();
  // input_tokens = miss + hit + write（见 log.ts），写入量由差得出。
  const cost = costUsd(row.provider, row.model, {
    input: row.cache_miss_tokens, cacheRead: row.cache_hit_tokens,
    cacheWrite: row.input_tokens - row.cache_miss_tokens - row.cache_hit_tokens, output: row.output_tokens,
  }, new Date(at));
  ledger.db.prepare(`INSERT INTO model_calls (turn_id, episode_id, role, provider, model, attempt, input_tokens, cache_hit_tokens, cache_miss_tokens,
    output_tokens, ttft_ms, duration_ms, stop_reason, error_status, cost_usd, requests, peak_input_tokens, at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.turn_id, row.episode_id, row.role, row.provider, row.model, row.attempt, row.input_tokens, row.cache_hit_tokens, row.cache_miss_tokens,
      row.output_tokens, row.ttft_ms, row.duration_ms, row.stop_reason, row.error_status, cost, row.requests ?? null, row.peak_input_tokens ?? null, at);
}

export function workerUsage(ledger: Ledger, ticketId: string, usage: object | null): void {
  ledger.db.prepare('UPDATE tickets SET usage = ? WHERE id = ?').run(usage === null ? null : JSON.stringify(usage), ticketId);
}

// 工人 CLI 报的分项，input 不含缓存；一张卡可能跑多轮，逐轮累加。
export type WorkerUsage = { input: number; cache_read: number; cache_write: number; output: number };
/** 自带工人走 API 密钥花的，按本地月份记：票会跨月、模型会删，事后再按票上的总词元算不准。unpriced 是没单价的词元。 */
type Spent = Record<string, { usd: number; unpriced: number }>;
/** bill 只有自带工人给：花在哪家哪个型号、哪个月。 */
export function addWorkerUsage(ledger: Ledger, ticketId: string, add: WorkerUsage, bill?: { provider: string; model: string; month: string }): void {
  const row = ledger.db.prepare('SELECT usage FROM tickets WHERE id = ?').get(ticketId) as { usage: string | null };
  const prev: WorkerUsage & { spent?: Spent } = row.usage === null ? { input: 0, cache_read: 0, cache_write: 0, output: 0 } : JSON.parse(row.usage) as WorkerUsage;
  const sum = { input: prev.input + add.input, cache_read: prev.cache_read + add.cache_read, cache_write: prev.cache_write + add.cache_write, output: prev.output + add.output };
  let { spent } = prev;
  if (bill) {
    const usd = costUsd(bill.provider, bill.model, { input: add.input, cacheRead: add.cache_read, cacheWrite: add.cache_write, output: add.output }, new Date());
    const was = spent?.[bill.month] ?? { usd: 0, unpriced: 0 };
    spent = { ...spent, [bill.month]: { usd: was.usd + (usd ?? 0), unpriced: was.unpriced + (usd === null ? add.input + add.cache_read + add.cache_write + add.output : 0) } };
  }
  workerUsage(ledger, ticketId, { ...sum, total: sum.input + sum.cache_read + sum.cache_write + sum.output, ...(spent && { spent }) });
}

export function quotaSample(ledger: Ledger, s: { who: string; window: string; windowMins?: number | null; usedPct: number; resetsAt: string | null; ref?: string; at?: string }): void {
  ledger.db.prepare('INSERT INTO quota_samples (who, window, window_mins, used_pct, resets_at, ref, at) VALUES (?,?,?,?,?,?,?)')
    .run(s.who, s.window, s.windowMins ?? null, s.usedPct, s.resetsAt, s.ref ?? null, s.at ?? new Date().toISOString());
}

export function pruneCalls(ledger: Ledger, now: Date): number {
  const cutoff = new Date(now.getTime() - CALL_KEEP_DAYS * 86400000).toISOString();
  return ledger.db.prepare('DELETE FROM model_calls WHERE at < ?').run(cutoff).changes;
}
