import type { Ledger } from '../ledger/db.ts';
import { parseAt } from '../scheduler/timing.ts';
import { METRICS } from './defs.ts';

export function report(ledger: Ledger, from: Date, to: Date): Record<string, number | null> {
  const f = from.toISOString(); const t = to.toISOString();
  return Object.fromEntries(METRICS.map((m) => [m.key, m.compute(ledger, f, t)]));
}

/** day: YYYY-MM-DD，按 timezone 的日界。null 的不写，重跑覆盖。 */
export function rollupDay(ledger: Ledger, day: string, timezone: string): void {
  const midnight = (d: string) => parseAt(`${d} 00:00`, timezone) as Date;
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const values = report(ledger, midnight(day), midnight(next));
  const put = ledger.db.prepare('INSERT OR REPLACE INTO metrics_daily (day, metric, value) VALUES (?,?,?)');
  ledger.db.transaction(() => {
    for (const [metric, value] of Object.entries(values)) if (value !== null) put.run(day, metric, value);
  })();
}

export function formatReport(values: Record<string, number | null>): string {
  return METRICS.map((m) => {
    const v = values[m.key] ?? null;
    return `${m.label}：${v === null ? '未知' : `${Math.round(v * 100) / 100} ${m.unit}`}`;
  }).join('\n');
}
