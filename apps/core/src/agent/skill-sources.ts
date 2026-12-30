import { NEGATIVE } from '../feedback/index.ts';
import type { Ledger } from '../ledger/db.ts';

// 哪些事算做成了、什么时候做成的。起草只看「做成时刻」晚不晚于上次，所以同一件事的这个时刻定了就不能再变。

const QUIET_MS = 30 * 60_000;
export type Source = { id: string; title: string; done_at: string };
type Episode = { id: string; title: string; status: string; closed_at: string | null };

/** 票全做成的，是交付后安静满半小时那一刻；提前点了收下就是收下那一刻。没有票、没全做成、交付后主人不满意的，等收下才算。 */
function doneAt(ledger: Ledger, e: Episode): number | null {
  const { db } = ledger;
  const closed = e.closed_at === null ? null : Date.parse(e.closed_at);
  // 结束时刻取汇报事实里的：updated_at 改一下汇报方式也会变。bot 的票没有这种事实。
  const tickets = (db.prepare(`SELECT status,outcome,COALESCE((SELECT MAX(f.at) FROM report_facts f WHERE f.ticket_id=t.id AND f.op_id LIKE '%:ended:%'),updated_at) AS at FROM tickets t WHERE episode_id=?`)
    .all(e.id) as { status: string; outcome: string | null; at: number | string }[]).filter((t) => t.outcome !== 'cancelled');
  if (!tickets.length || tickets.some((t) => t.status !== 'ended' || (t.outcome !== 'done' && t.outcome !== 'end'))) return closed;
  const delivered = Math.max(...tickets.map((t) => new Date(t.at).getTime()));

  // 这半小时里主人又说了话就从那句重新数，有轮次在跑就等它跑完；安静过了，之后再有动静也不往后挪。
  const said = (db.prepare("SELECT created_at AS at FROM inbound WHERE episode_id=? AND source='chat'").all(e.id) as { at: string }[]).map((r) => ({ from: Date.parse(r.at), until: Date.parse(r.at) + QUIET_MS }));
  const turns = (db.prepare('SELECT status,started_at,ended_at FROM turns WHERE episode_id=?').all(e.id) as { status: string; started_at: string; ended_at: string | null }[])
    .map((t) => ({ from: Date.parse(t.started_at), until: t.status === 'running' ? Infinity : Date.parse(t.ended_at ?? t.started_at) }));
  let quiet = delivered + QUIET_MS;
  for (const s of [...said.filter((s) => s.from > delivered), ...turns].sort((a, b) => a.from - b.from)) if (s.from < quiet) quiet = Math.max(quiet, s.until);

  const bad = (db.prepare(`SELECT at FROM feedback WHERE episode_id=? AND signal IN (${NEGATIVE.map(() => '?').join(',')})`).all(e.id, ...NEGATIVE) as { at: string }[]).map((r) => Date.parse(r.at)).filter((at) => at >= delivered);
  if (closed === null) return bad.length || quiet === Infinity ? null : quiet;
  if (bad.some((at) => at < quiet)) return closed;
  return closed >= delivered ? Math.min(quiet, closed) : quiet;
}

/** since 到 now 之间做成的活，按做成的先后。 */
export function finishedWork(ledger: Ledger, since: Date, now: Date): Source[] {
  const rows = ledger.db.prepare("SELECT id,title,status,closed_at FROM episodes WHERE lane='work' AND (status='open' OR (status='accepted' AND closed_at>?))").all(since.toISOString()) as Episode[];
  return rows.flatMap((e) => {
    const at = doneAt(ledger, e);
    return at !== null && at > since.getTime() && at <= now.getTime() ? [{ id: e.id, title: e.title, done_at: new Date(at).toISOString() }] : [];
  }).sort((a, b) => a.done_at.localeCompare(b.done_at));
}
