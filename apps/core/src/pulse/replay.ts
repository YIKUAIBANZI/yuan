import { clock, localDate } from '../scheduler/timing.ts';
import { dispatchNotice, heldNotice, type DispatchFact } from './decisions.ts';
import { DAY_MAX, HOURS } from './store.ts';

export type ReplayRun = {
  id: number; at: string; kind: 'idle' | 'do' | 'watch'; outcome: string | null;
  /** 只放同轮成功入队且不晚于收尾的回执，不放任务今天的状态。 */
  facts: DispatchFact[]; finishedAt: string | null;
};
export type ReplayDecision = { id: number; at: string; oldSent: boolean; newSent: boolean; message: string; used: number; reason: string };

/** 固定历史选择，只回放“是否交代”，不补造 idle / 缺失 watch 的候选。 */
export function replay(runs: ReplayRun[], timezone: string): ReplayDecision[] {
  const used = new Map<string, number>();
  const told = new Set<string>();
  return [...runs].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id - b.id).map((r) => {
    const day = localDate(new Date(r.at), timezone);
    let n = used.get(day) ?? 0;
    const oldSent = r.outcome === 'sent';
    let newSent = false; let message = ''; let reason: string;
    if (n >= DAY_MAX) reason = 'daily_cap';
    else {
      const held = heldNotice([{ at: r.at, manual: 0 }], new Date(r.finishedAt ?? r.at), timezone);
      message = r.kind === 'do' && !held ? dispatchNotice(r.facts, told) : '';
      newSent = oldSent || !!message;
      reason = oldSent ? 'historical_sent' : message ? 'dispatched' : held ? 'night' : 'silent';
      if (r.kind === 'do' || (r.kind === 'watch' && newSent)) n++;
      if (newSent) for (const f of r.facts) told.add(f.ticketId);
    }
    used.set(day, n);
    return { id: r.id, at: r.at, oldSent, newSent, message: oldSent ? '' : message, used: n, reason };
  });
}

/** 缺行单独展示：夜间/额度只表示规则足以拦住，其余保留 unknown。 */
export function replayHours(runs: ReplayRun[], start: Date, days: number, timezone: string) {
  const decisions = replay(runs, timezone);
  return Array.from({ length: days * 24 }, (_, i) => {
    const at = new Date(start.getTime() + i * 3600_000);
    const day = localDate(at, timezone);
    const rows = decisions.filter((r) => Date.parse(r.at) >= at.getTime() && Date.parse(r.at) < at.getTime() + 3600_000);
    const used = decisions.filter((r) => Date.parse(r.at) < at.getTime() && localDate(new Date(r.at), timezone) === day).at(-1)?.used ?? 0;
    return { at: at.toISOString(), ids: rows.map((r) => r.id), reason: rows.length ? 'recorded' : Number(clock(at, timezone).slice(0, 2)) < HOURS[0] ? 'night' : used >= DAY_MAX ? 'daily_cap' : 'unknown' };
  });
}
