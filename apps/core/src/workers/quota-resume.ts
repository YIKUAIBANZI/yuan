import type { WorkerQuota } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { Tickets } from '../ledger/tickets.ts';
import { quotaUntil } from './quota.ts';
import type { WorkersRegistry } from './registry.ts';
import { blockedWorkers } from './status.ts';

// 额度用完停下的单，到重置时间自动在同一单、同一会话（同一分支）接着做，不等人点「继续」，也不靠后台一拍（0–8 点不跑）。
// 重置时间按 quotaUntil 认；认不出或没给就按记下后 5 小时。到点后再等一分钟，免得卡在重置那一刻又撞上。
// 到点这个工人还被别的单更晚的额度事件挡着，就先不动，照旧挂在「等你」，等那个时间过了再续。
// 续上以后额度还没回来，工人会再撞一次限额：report 照旧挂回「等你」、出额度卡，这里按新的重置时间再排。
export const QUOTA_RESUME_GRACE_MS = 60_000;

type Row = { ticket_id: string; assignment_id: string; worker: string; payload: string; at: string };

/** 到点的就续上，返回续上的票号。workers 是模型页此刻的工人表：不在表里的就留给主人换工人。 */
export function resumeDueQuota(ledger: Ledger, now: Date, workers: WorkersRegistry['workers']): string[] {
  const db = ledger.db; const t = new Tickets(ledger);
  const blocked = blockedWorkers(ledger, workers, now);
  const rows = db.prepare(`SELECT t.id AS ticket_id, a.id AS assignment_id, a.worker, e.payload, e.at FROM tickets t
    JOIN assignments a ON a.id = (SELECT id FROM assignments WHERE ticket_id = t.id ORDER BY rowid DESC LIMIT 1)
    JOIN worker_events e ON e.id = (SELECT id FROM worker_events WHERE assignment_id = a.id AND kind = 'worker_quota' ORDER BY id DESC LIMIT 1)
    WHERE t.status = 'waiting_user' AND a.status = 'completed' ORDER BY t.rowid`).all() as Row[];
  const due = rows.filter(r => quotaUntil(JSON.parse(r.payload) as WorkerQuota, new Date(r.at)).getTime() + QUOTA_RESUME_GRACE_MS <= now.getTime() && !blocked.has(r.worker) && Object.hasOwn(workers, r.worker));
  return due.flatMap(r => db.transaction(() => {
    // 同一事务里再看一眼：主人刚点了「继续」或换了工人，最新一轮就不是这一轮了。
    const ticket = t.get(r.ticket_id); const a = t.latest(r.ticket_id);
    if (ticket?.status !== 'waiting_user' || a?.id !== r.assignment_id) return [];
    const s = t.session(a.session_id); const next = newId('asg'); const at = now.toISOString();
    db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'queued')").run(next, ticket.id, a.session_id, a.worker, a.node_id);
    // 有工人会话就续那个会话；撞限额时会话还没建起来，就在同一 worktree 里新开一个。
    t.effect(`quota-resume:${a.id}`, s.external_id ? 'resume' : 'start_assignment', { assignmentId: next, ticketId: ticket.id, quotaResume: true });
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=? AND status='open'").run(`worker-quota:${a.id}`);
    const plain = (JSON.parse(ticket.mandate) as { repo?: string | null }).repo === null;
    const text = `${ticket.title}：额度到点重置了，工人在${plain ? '同一单里' : '同一单、同一分支上'}接着做。`;
    const op = `quota-resume:${a.id}`; const thread = ticket.origin_thread_id;
    db.prepare('INSERT OR IGNORE INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(op, op, thread, '[]', text);
    db.prepare('INSERT OR IGNORE INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES(?,?,?,?,?,?)').run(op, 'report', thread, ticket.id, text, at);
    return [ticket.id];
  })());
}
