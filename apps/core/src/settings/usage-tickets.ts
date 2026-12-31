// 工人的用量按上报时间拆开：用量页和派活前查每天上限都用这一份，两处的数才对得上。
import type { UsageSplit } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';

export type TicketPart = { at: string; split: UsageSplit };

export const splitTokens = (s: UsageSplit) => s.input + s.cache_read + s.cache_write + s.output;

const DAY_MS = 86400000;
/** 这一刻的本地钟面，当成 UTC 的毫秒数。换一次时区很贵，一年有几万个时刻要换：UTC 一天头尾的偏移一样就整天沿用，不一样（夏令时切换那天）才逐个算。 */
function wallClock(timezone: string): (ms: number) => number {
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short', timeStyle: 'medium' });
  const offset = (ms: number) => Date.parse(`${f.format(ms).replace(' ', 'T')}Z`) - ms;
  const days = new Map<number, number | null>();
  return (ms) => {
    const day = Math.floor(ms / DAY_MS);
    let same = days.get(day);
    if (same === undefined) { const start = offset(day * DAY_MS); days.set(day, same = start === offset((day + 1) * DAY_MS) ? start : null); }
    return ms + (same ?? offset(ms));
  };
}

/** 本地时区的 YYYY-MM-DDTHH。要换很多个时刻就反复用同一个。 */
export function hourOf(timezone: string): (d: Date) => string {
  const wall = wallClock(timezone);
  return (d) => new Date(wall(d.getTime())).toISOString().slice(0, 13);
}

/** since 之后有用量的票，每张拆成几份：每次上报一份，和票上的数差的那些算在票最后更新的那一刻。全部加起来等于票上的数。 */
export function ticketParts(ledger: Ledger, since: string): Map<string, TicketPart[]> {
  // 上报用量不改 updated_at，跑了很久的票看着像没动过，所以没结束的都要看。
  const picked = "t.usage IS NOT NULL AND (t.updated_at >= ? OR t.status <> 'ended')";
  const reported = new Map<string, TicketPart[]>();
  // 早期的上报没有分项，票上也没加它，不算。CROSS JOIN 是定死从票查起：不然 SQLite 每次都把全部用量事件扫一遍。
  for (const { ticket, at, ...split } of ledger.db.prepare(`SELECT a.ticket_id AS ticket, e.at, json_extract(e.payload,'$.input') AS input, json_extract(e.payload,'$.cache_read') AS cache_read,
      json_extract(e.payload,'$.cache_write') AS cache_write, json_extract(e.payload,'$.output') AS output
    FROM tickets t CROSS JOIN assignments a ON a.ticket_id = t.id CROSS JOIN worker_events e ON e.assignment_id = a.id
    WHERE ${picked} AND e.kind='usage' AND json_type(e.payload,'$.input') IN ('integer','real')`).all(since) as ({ ticket: string; at: string } & UsageSplit)[]) {
    const list = reported.get(ticket); if (list) list.push({ at, split }); else reported.set(ticket, [{ at, split }]);
  }
  const out = new Map<string, TicketPart[]>();
  for (const t of ledger.db.prepare(`SELECT t.id, t.usage, t.updated_at AS at FROM tickets t WHERE ${picked}`).all(since) as { id: string; usage: string; at: string }[]) {
    const u = JSON.parse(t.usage) as UsageSplit;
    const whole: UsageSplit = { input: u.input, cache_read: u.cache_read, cache_write: u.cache_write, output: u.output };
    let parts = reported.get(t.id) ?? [];
    const rest = { ...whole };
    for (const { split: s } of parts) { rest.input -= s.input; rest.cache_read -= s.cache_read; rest.cache_write -= s.cache_write; rest.output -= s.output; }
    if (Math.min(rest.input, rest.cache_read, rest.cache_write, rest.output) < 0) parts = [{ at: t.at, split: whole }];
    else if (parts.length === 0 || splitTokens(rest) > 0) parts.push({ at: t.at, split: rest });
    const recent = parts.filter((p) => p.at >= since);
    if (recent.length > 0) out.set(t.id, recent);
  }
  return out;
}
