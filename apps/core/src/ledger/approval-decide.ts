import type { Approval, TaskGrantDetail } from '@yuan/shared';
import type { Ledger } from './db.ts';
import { approvalApprovable } from './approval-executors.ts';
import { lapsed, resolveApprovalCards } from './inbox.ts';
import { requestSteer, SteerError } from './steers.ts';
import { addTaskGrant } from './task-grants.ts';
import { Tickets } from './tickets.ts';
import { ticketEpisode } from '../episodes/episodes.ts';
import { signal } from '../feedback/index.ts';

export type Decision = { ok: true; ticketId: string } | { ok: false; reason: 'not_pending' | 'not_approvable' | 'expired' };

/** 看板和聊天共用的批/拒。actor 是看板会话 id 或 `chat:<via>`，写进 board_audit，deniedActions 靠它认「Banz 拒绝」。 */
export function decideApproval(ledger: Ledger, id: string, decision: 'approve' | 'reject', actor: string, why?: string): Decision {
  const db = ledger.db;
  const a = db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as Approval | undefined;
  if (!a) return { ok: false, reason: 'not_pending' };
  if (a.status !== 'pending') return { ok: false, reason: expired(ledger, a) ? 'expired' : 'not_pending' };
  if (decision === 'approve' && lapsed(ledger, a.ticket_id)) return { ok: false, reason: 'expired' };
  if (decision === 'approve' && !approvalApprovable(a, JSON.parse(a.detail))) return { ok: false, reason: 'not_approvable' };
  try {
    db.transaction(() => {
      if (decision === 'approve') approve(ledger, a, actor); else reject(ledger, a, actor, why);
      signal(ledger, { episodeId: ticketEpisode(ledger, a.ticket_id), targetKind: 'proposal', targetId: a.id, signal: decision === 'approve' ? 'accept' : 'reject' });
    })();
  } catch (error) {
    // 任务这时已经结束：补充送不进去，这张卡就算过期，账本整笔回滚。
    if (error instanceof SteerError) return { ok: false, reason: 'expired' };
    throw error;
  }
  return { ok: true, ticketId: a.ticket_id };
}

/** 任务结束或被取消，卡还挂着也不算数了。只有聊天里看这个；看板照旧能拒已结束任务的卡。 */
export function expired(ledger: Ledger, a: Approval): boolean {
  if (a.status === 'expired') return true;
  if (a.status === 'denied') return 'resolution_reason' in (JSON.parse(a.detail) as object);
  if (a.status !== 'pending') return false;
  return lapsed(ledger, a.ticket_id);
}
/** 点了批或拒却不算数时，告诉主人为什么。 */
export function undecidable(ledger: Ledger, a: Approval): string {
  if (!expired(ledger, a)) return a.status === 'pending' ? '这张卡现在只能拒绝' : `这张卡已经${a.status === 'approved' ? '批' : '拒'}过了`;
  const why = a.status === 'expired' ? (JSON.parse(a.exec_result ?? '{}') as { reason?: string }).reason
    : a.status === 'denied' ? (JSON.parse(a.detail) as { resolution_reason?: string }).resolution_reason : '任务已经结束';
  return `已失效：${why ?? '任务已经结束'}`;
}

function reject(ledger: Ledger, a: Approval, actor: string, why?: string): void {
  const db = ledger.db; const tickets = new Tickets(ledger);
  const detail = JSON.parse(a.detail) as { steer_id?: string; action?: string; attempted?: boolean; tool?: string };
  const at = new Date().toISOString();
  db.prepare("UPDATE approvals SET status='denied',decided_at=? WHERE id=? AND status='pending'").run(at, a.id);
  resolveApprovalCards(ledger, a.id, '主人拒绝了');
  if (a.action === 'steer_action')
    db.prepare("UPDATE steers SET status='refused',reason='主人拒绝了' WHERE id=? AND status='blocked'").run(detail.steer_id);
  else if (a.action === 'task_grant') {
    const grant = JSON.parse(a.detail) as TaskGrantDetail;
    if (why) db.prepare('UPDATE approvals SET detail=? WHERE id=?').run(JSON.stringify({ ...grant, reject_reason: why }), a.id);
    if (tickets.get(a.ticket_id)?.status !== 'ended') requestSteer(ledger, { ticketId: a.ticket_id, source: 'card', fromDecision: true, op: `task-grant-denied:${a.id}`,
      text: `主人没批「${grant.text}」。${why ? `理由：${why}。` : ''}别再要同一项，也别绕过去；按没有它接着做，做不了的部分如实写明。` });
  }
  else {
    tickets.effect(`permission-reject:${a.id}`, 'reject_permission', { approvalId: a.id, ticketId: a.ticket_id });
    if (detail.attempted !== false) requestSteer(ledger, {
      ticketId: a.ticket_id, source: 'card', fromDecision: true, text: `不允许：${detail.action === 'external_tool' ? `用 ${detail.tool}` : detail.action ?? a.action}，主人拒绝了。不要重试或绕过，继续做其他部分并如实汇报`, op: `approval-reject:${a.id}`, rejectionApprovalId: a.id
    });
  }
  db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(at, 'approval.reject', actor, a.id);
}

function approve(ledger: Ledger, a: Approval, actor: string): void {
  const db = ledger.db; const tickets = new Tickets(ledger);
  const at = new Date().toISOString();
  db.prepare("UPDATE approvals SET status='approved',decided_at=?,approved_session=? WHERE id=? AND status='pending'").run(at, actor, a.id);
  resolveApprovalCards(ledger, a.id, '主人批准了');
  if (a.action === 'steer_action') {
    const detail = JSON.parse(a.detail) as { steer_id?: string; categories?: string[] };
    const ticket = tickets.get(a.ticket_id);
    if (!ticket) throw new SteerError(404, '任务不存在');
    // D67：授权带来源；只记这次批准放行了哪些类别，不并入 allowed。
    const mandate = JSON.parse(ticket.mandate) as Record<string, unknown> & { grants?: unknown[] };
    const grants = [...(Array.isArray(mandate.grants) ? mandate.grants : []), { approval_id: a.id, session_id: actor, categories: detail.categories ?? [], at }];
    db.prepare('UPDATE tickets SET mandate=?,updated_at=? WHERE id=?').run(JSON.stringify({ ...mandate, grants }), at, a.ticket_id);
    const steer = db.prepare("SELECT assignment_id FROM steers WHERE id=? AND status='blocked'").get(detail.steer_id) as { assignment_id: string | null } | undefined;
    if (steer) {
      db.prepare("UPDATE steers SET status='recorded',reason=NULL WHERE id=? AND status='blocked'").run(detail.steer_id);
      tickets.effect(`steer:${detail.steer_id}`, 'send_steer', { steerId: detail.steer_id, ticketId: a.ticket_id, assignmentId: steer.assignment_id ?? undefined });
    }
    // 补充放行是 core 内建动作，批准即执行完；不挡完成判定。
    db.prepare('UPDATE approvals SET executed_at=?,exec_result=? WHERE id=?').run(at, JSON.stringify({ ok: true, text: steer ? '补充已放行，转给工人' : '补充已不在等待状态，只记下授权' }), a.id);
  }
  else if (a.action === 'task_grant') {
    const grant = JSON.parse(a.detail) as TaskGrantDetail;
    addTaskGrant(ledger, a.id, a.ticket_id, grant, at);
    requestSteer(ledger, { ticketId: a.ticket_id, source: 'card', fromDecision: true, op: `task-grant:${a.id}`, text: `主人批了「${grant.text}」，接着做原来的任务。` });
    db.prepare('UPDATE approvals SET executed_at=?,exec_result=? WHERE id=?').run(at, JSON.stringify({ ok: true, text: '已放开，工人在原单接着做' }), a.id);
  }
  else tickets.effect(`approval-exec:${a.id}`, 'execute_approval', { approvalId: a.id, ticketId: a.ticket_id });
  db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(at, 'approval.approve', actor, a.id);
}
