// 每家每个额度窗口的最新读数：用量页、get_quota 和「工人是不是还被额度挡着」看的是同一份。
import type { Ledger } from '../ledger/db.ts';

export type QuotaSample = { family: string; window: string; window_mins: number | null; used_pct: number; resets_at: string | null; at: string };

// 每家每个窗口只留最新的一条；who 是 brain:<家> 或工人名，认不出是哪家的不给，周期已经过了的不给；没报重置时间的，读数比窗口还老就算过了。
export function latestQuotas(ledger: Ledger, familyOfWorker: (name: string) => string | undefined, now: Date): QuotaSample[] {
  const samples = ledger.db.prepare(`SELECT q.who, q.window, q.window_mins, q.used_pct, q.resets_at, q.at FROM quota_samples q
    JOIN (SELECT who, window, MAX(at) AS at FROM quota_samples GROUP BY who, window) m ON m.who = q.who AND m.window = q.window AND m.at = q.at`).all() as (Omit<QuotaSample, 'family'> & { who: string })[];
  const latest = new Map<string, QuotaSample>();
  for (const { who, ...s } of samples) {
    const family = who.startsWith('brain:') ? who.slice(6) : familyOfWorker(who);
    const over = s.resets_at !== null ? Date.parse(s.resets_at) : s.window_mins !== null ? Date.parse(s.at) + s.window_mins * 60000 : Infinity;
    if (family === undefined || over <= now.getTime()) continue;
    const key = `${family}\n${s.window}`; const was = latest.get(key);
    if (!was || was.at < s.at) latest.set(key, { family, ...s });
  }
  return [...latest.values()];
}
