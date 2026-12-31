import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { zonedTimestamp } from './memory/archive.ts';
import type { TmpCleanupResult } from './workers/tmp-cleanup.ts';
import type { Ledger } from './ledger/db.ts';
import { recordCall, type Role } from './metrics/calls.ts';
import { noteModelHealth } from './ledger/model-down.ts';

export function logTmpCleanup(dataDir: string, timezone: string, result: TmpCleanupResult, now = new Date()): void {
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  appendFileSync(join(dataDir, 'logs', `core-${zonedTimestamp(now, timezone).slice(0,10)}.log`), `${JSON.stringify({ type: 'tmp_cleanup', ...result })}\n`);
}

type Attempt = {
  turn_id: string | null; provider: string; model: string; attempt: number;
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number };
  ttft_ms: number | null; duration_ms: number; stop_reason: string; error_status?: number | null;
  requests?: number | undefined; peak_input_tokens?: number | undefined;
  /** 没答上时平台或网络报的原话，密钥已抹掉。 */
  error?: string | undefined;
};
export function logAttempt(dataDir: string, timezone: string, entry: Attempt, now = new Date()): void {
  const { turn_id, provider, model, attempt, usage, ttft_ms, duration_ms, stop_reason, error_status, error } = entry;
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  const line = { turn_id, provider, model, attempt, input_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    cache_hit_tokens: usage.cacheRead, cache_miss_tokens: usage.input, output_tokens: usage.output,
    ttft_ms, duration_ms, stop_reason, ...(error_status !== undefined && { error_status }), ...(error && { error }) };
  appendFileSync(join(dataDir, 'logs', `core-${zonedTimestamp(now, timezone).slice(0, 10)}.log`), `${JSON.stringify(line)}\n`);
}

// 每次模型调用：文件日志照写（14 天），同时进账本 model_calls（400 天，算成本、周报和用量日历）。
export function logCall(ledger: Ledger, dataDir: string, timezone: string, entry: Attempt & { role: Role; episode_id: string | null }, now = new Date()): void {
  logAttempt(dataDir, timezone, entry, now);
  const { usage } = entry;
  recordCall(ledger, { turn_id: entry.turn_id, episode_id: entry.episode_id, role: entry.role, provider: entry.provider, model: entry.model,
    attempt: entry.attempt, input_tokens: usage.input + usage.cacheRead + usage.cacheWrite, cache_hit_tokens: usage.cacheRead,
    cache_miss_tokens: usage.input, output_tokens: usage.output, ttft_ms: entry.ttft_ms, duration_ms: entry.duration_ms,
    stop_reason: entry.stop_reason, error_status: entry.error_status ?? null,
    requests: entry.requests ?? null, peak_input_tokens: entry.peak_input_tokens ?? null, at: now.toISOString() });
  noteModelHealth(ledger, entry, now);
}

// 每轮一行：各层估了多少、前缀哈希变没变、长期记忆哪几份放不下被截了，和模型报的实际输入对着看估得准不准。
export function logContext(dataDir: string, timezone: string, entry: {
  turn_id: string; layers: { id: string; tokens: number }[]; prefix_hash: string; history_note: boolean; memory_truncated: string[]; real_input: number | null; wait_ms: number | null;
}, now = new Date()): void { logMemory(dataDir, timezone, { type: 'context', ...entry }, now); }

export function logMemory(dataDir: string, timezone: string, entry: { type: string; [key: string]: unknown }, now = new Date()): void {
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  appendFileSync(join(dataDir, 'logs', `core-${zonedTimestamp(now, timezone).slice(0, 10)}.log`), `${JSON.stringify(entry)}\n`);
}
/** 给主人看的原因，只分真能分清的几类。 */
export function failureWords(error: unknown): string {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  if (/^(ENOSPC|EDQUOT|EACCES|EPERM|EROFS)$|^SQLITE_(FULL|READONLY|CANTOPEN|PERM)/.test(code)) return '磁盘满了或没权限写';
  if (/^SQLITE_(BUSY|LOCKED|CORRUPT|NOTADB)/.test(code)) return '账本数据库忙或坏了';
  return '出错了，原因在日志里';
}
/** 记下一次失败的真原因，返回给主人看的那句。 */
export function logFailure(dataDir: string, timezone: string, type: string, error: unknown, fields: Record<string, unknown> = {}): string {
  const cause = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) };
  // 数据目录写不进时日志也写不进：那句话照样要回给他。
  try { logMemory(dataDir, timezone, { type, ...fields, ...cause }); } catch { /* 写不进就不记 */ }
  return failureWords(error);
}
export function logConsolidate(dataDir: string, timezone: string, entry: {
  status: 'ok' | 'noop' | 'failed'; variant: 'purpose' | 'verify'; model: string;
  actions: { add: number; update: number; supersede: number; keep: number }; tokens: number;
}, now = new Date()): void { logMemory(dataDir, timezone, { type: 'consolidate', ...entry }, now); }

// 日志保留 14 天（SPEC §5.8）：今天算第 1 天，第 15 天起的 core-YYYY-MM-DD.log 删除。只认这个命名，其它文件（含 launchd.*.log）不动。
export const LOG_KEEP_DAYS = 14;
export function pruneLogs(dataDir: string, timezone: string, now = new Date()): { removed: string[]; errors: string[] } {
  const today = Date.parse(`${zonedTimestamp(now, timezone).slice(0, 10)}T00:00:00Z`);
  const removed: string[] = []; const errors: string[] = [];
  let names: string[];
  try { names = readdirSync(join(dataDir, 'logs')); }
  catch (error) { return { removed, errors: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? [] : ['logs 目录读不到'] }; }
  for (const name of names.sort()) {
    const match = /^core-(\d{4}-\d{2}-\d{2})\.log$/.exec(name);
    if (!match) continue;
    const day = Date.parse(`${match[1]}T00:00:00Z`);
    if (!Number.isFinite(day) || (today - day) / 86400000 < LOG_KEEP_DAYS) continue;
    try { unlinkSync(join(dataDir, 'logs', name)); removed.push(name); }
    catch { errors.push(name); }
  }
  return { removed, errors };
}
