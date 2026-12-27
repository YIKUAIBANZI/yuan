import type Database from 'better-sqlite3';
import { PAUSED_SQL } from '../ledger/assignments.ts';
import { endedLabel, liveLabel } from '../ledger/worker-results.ts';

export type LinkedTicket = { id: string; title: string; status: string; outcome: string | null; /** 主人暂停着。 */ paused: boolean; word: string; /** 派出它的那一轮。 */ turn: string | null };
type Row = Omit<LinkedTicket, 'word' | 'paused'> & { paused: number; plain: number; op: string | null };

/**
 * 票和派出它的那一轮，按派出的先后。认 mandate.src_event_ids 里头一句所在的轮：「先做」的票后面还跟着主人早先那句话，那句的轮不是派它的。
 * 定时轮、bot 做交来的活时派的票没有来话可记，看清单是哪一轮写的、派活动作号里的轮号。
 */
export function linkedTickets(db: Database.Database, only?: string[]): LinkedTicket[] {
  const pick = only === undefined ? '' : 'WHERE t.id IN (SELECT value FROM json_each(?))';
  const rows = db.prepare(`SELECT t.id,t.title,t.status,t.outcome,json_type(t.mandate,'$.repo') IS 'null' AS plain,${PAUSED_SQL} AS paused,json_extract(t.mandate,'$.op') AS op,
    (SELECT i.turn_id FROM json_each(t.mandate,'$.src_event_ids') e JOIN inbound i ON i.id=e.value WHERE i.turn_id IS NOT NULL ORDER BY e.key LIMIT 1) AS turn
    FROM tickets t ${pick} ORDER BY t.created_at,t.rowid`).all(...(only === undefined ? [] : [JSON.stringify(only)])) as Row[];
  if (rows.some((r) => r.turn === null)) {
    const planned = new Map((db.prepare('SELECT s.ticket_id,p.turn_id FROM plan_steps s JOIN plans p ON p.id=s.plan_id WHERE s.ticket_id IS NOT NULL').all() as { ticket_id: string; turn_id: string }[]).map((p) => [p.ticket_id, p.turn_id]));
    const dispatched = new Map((db.prepare("SELECT op_id,json_extract(payload,'$.ticketId') AS ticket FROM effects WHERE op_id>='dispatch:' AND op_id<'dispatch;'").all() as { op_id: string; ticket: string }[]).map((e) => [e.ticket, e.op_id]));
    for (const r of rows) r.turn ??= planned.get(r.id) ?? turnOfOp(dispatched.get(r.id) ?? r.op);
  }
  return rows.map((t) => ({ id: t.id, title: t.title, status: t.status, outcome: t.outcome, paused: t.paused === 1, turn: t.turn, word: t.status === 'ended' ? endedLabel(t.outcome, t.plain === 1) : liveLabel(t.status, t.paused) }));
}
/** 派活的动作号是「dispatch 或 assign:轮号:参数哈希:第几次」，轮号里自己也有冒号。 */
const turnOfOp = (op: string | null): string | null => op && /^(?:dispatch|assign):(.+):[^:]+:\d+$/.exec(op)?.[1] || null;
