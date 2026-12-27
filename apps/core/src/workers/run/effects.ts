import type { Effect } from '@yuan/shared';
import type { Delegation } from '@yuan/shared';
import { escalateDelegation } from '../../ledger/delegations.ts';
import { settlePermission } from '../pending-permissions.ts';
import { effectFailure, STEER_EXHAUSTED } from '../../ledger/effects.ts';
import { savedEvidence } from './completion-gate.ts';
import { finish, report } from './report.ts';
import { failSteers } from './steer.ts';
import type { RunnerState } from './state.ts';
export function notifyAlert(run: RunnerState, effect: Effect, payload: { ticketId: string }): string {
  const { inboxId } = JSON.parse(effect.payload) as { inboxId: string };
  const card = run.options.ledger.db.prepare('SELECT body FROM inbox_items WHERE id=?').get(inboxId) as { body: string } | undefined;
  if (!card) throw new Error('告警卡缺失，无法通知');
  const at = new Date().toISOString();
  const body = JSON.parse(card.body) as { title: string; text: string };
  const ticket = payload.ticketId ? run.tickets.get(payload.ticketId) : undefined;
  const thread = ticket?.origin_thread_id ?? 'thr-main';
  const text = `${ticket?.title ?? '运行巡检'}：${body.title}。${body.text}`;
  const op = `notify:${effect.op_id}`;
  run.options.ledger.db.transaction(() => {
    run.options.ledger.db.prepare('INSERT OR IGNORE INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(op, op, thread, '[]', text);
    run.options.ledger.db.prepare('INSERT OR IGNORE INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES(?,?,?,?,?,?)').run(op, 'report', thread, payload.ticketId, text, at);
  })();
  if (payload.ticketId) run.update(payload.ticketId);
  run.options.wakeRouter(); return '告警已记录并通知';
}
export function rejectPermission(run: RunnerState, effect: Effect, payload: { ticketId: string }): string {
  const { approvalId } = JSON.parse(effect.payload) as {
    approvalId: string;
  };
  const denied = run.options.ledger.db.prepare("SELECT detail FROM approvals WHERE id=? AND ticket_id=? AND status='denied'").get(approvalId,payload.ticketId) as { detail: string } | undefined;
  if (!denied)
    throw new Error('拒绝决定未落盘');
  settlePermission(run.options.ledger, approvalId, run.tickets.latest(payload.ticketId)?.status === 'stop_requested' || run.tickets.get(payload.ticketId)?.outcome === 'cancelled');
  const detail = JSON.parse(denied.detail) as { attempted?: boolean; assignment_id?: string };
  const a = run.tickets.latest(payload.ticketId);
  const ticket = run.tickets.get(payload.ticketId);
  if (detail.attempted === false && a && a.id === detail.assignment_id && a.status === 'completed' && ticket?.status === 'waiting_user') {
    report(run, a.id,'工人已结束','',`approval-reject:${approvalId}`,savedEvidence(run, a,ticket),false);
  }
  return '拒绝已记录；存活请求已回复';
}
export function effectFailed(run: RunnerState, effect: Effect, reason: string): void {
  if (effect.kind === 'delegate_question') {
    const { delegationId } = JSON.parse(effect.payload) as { delegationId: string };
    const d = run.options.ledger.db.prepare('SELECT * FROM delegations WHERE id=?').get(delegationId) as Delegation | undefined;
    if (d) { run.options.ledger.db.transaction(() => escalateDelegation(run.options.ledger,d,'代答处理失败，需要主人提供补充'))(); run.update(d.ticket_id); run.options.wakeRouter(); }
    return;
  }
  if (effect.kind === 'send_steer') {
    const { ticketId } = JSON.parse(effect.payload) as {
      ticketId: string;
    };
    failSteers(run, ticketId, STEER_EXHAUSTED);
    return;
  }
  if (effect.kind === 'discard_branch' || effect.kind === 'reject_permission' || effect.kind === 'execute_approval') {
    const { ticketId } = JSON.parse(effect.payload) as {
      ticketId: string;
    };
    run.update(ticketId);
    return;
  }
  const { assignmentId, ticketId } = JSON.parse(effect.payload) as {
    assignmentId: string;
    ticketId: string;
  };
  // 通知没发出去不是工人没干成，不能把这一单记成失败。
  if (effect.kind === 'notify') { run.update(ticketId); return; }
  const a = run.tickets.assignment(assignmentId);
  if (effect.kind === 'send_cancel') {
    report(run, a.id, a.cancel_kind === 'pause' ? '暂停请求发送失败，尚未确认停下' : '停止请求发送失败，尚未确认停止', '', 'cancel-failed');
    return;
  }
  finish(run, a.id, 'failed', effectFailure(effect.kind, reason));
}
