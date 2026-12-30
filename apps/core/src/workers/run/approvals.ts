import type { Approval, CorePushEvidence, Effect } from '@yuan/shared';
import { actionLabel } from '@yuan/shared';
import { expireApproval, resolveApprovalCards } from '../../ledger/inbox.ts';
import { isPaused } from '../../ledger/pause.ts';
import { recordReport } from '../../ledger/reports.ts';
import { requestSteer } from '../../ledger/steers.ts';
import { EXTERNAL_TOOL_ACTION } from '../worker-tools.ts';
import { settlePermissionApproved } from '../pending-permissions.ts';
import { ApprovalExpired, ApprovalNotSent, executorFor, type ExecResult } from '../../ledger/approval-executors.ts';
import { EffectDeferred } from '../../ledger/effects.ts';
import { criteriaOf } from '../completion.ts';
import { passed, pushDenied, savedEvidence } from './completion-gate.ts';
import { report } from './report.ts';
import type { RunnerState } from './state.ts';
export const APPROVED_REASON = '已批准，由元在你停下后执行';
export async function executeApproval(run: RunnerState, effect: Effect): Promise<string> {
  const { approvalId, ticketId } = JSON.parse(effect.payload) as { approvalId: string; ticketId: string };
  const db = run.options.ledger.db;
  const row = db.prepare('SELECT * FROM approvals WHERE id=? AND ticket_id=?').get(approvalId, ticketId) as Approval | undefined;
  // 已作废的卡（批准后对象变了）重放时不再执行，也不重试。
  if (row?.status === 'expired') return '这张卡已作废，没有执行';
  if (row?.status !== 'approved') throw new Error('批准决定未落盘');
  const detail = JSON.parse(row.detail) as Record<string, unknown> & { action?: string; assignment_id?: string };
  const label = actionLabel(String(detail.action ?? row.action));
  // 工人那头：还等着的权限请求回拒绝（ACP 不带理由，理由记进事件）；被批准的动作只由 core 执行。
  if (settlePermissionApproved(run.options.ledger, approvalId, APPROVED_REASON) && typeof detail.assignment_id === 'string')
    run.event(detail.assignment_id, 'permission_settled', { approval_id: approvalId, allow: false, reason: APPROVED_REASON });
  const prior = (() => { try { return row.exec_result ? JSON.parse(row.exec_result) as ExecResult : null; } catch { return { ok: false as const, reason: '执行结果读不出' }; } })();
  if (row.executed_at && prior?.ok === true) return prior.text ?? '已执行';
  if (prior?.ok === false) return `执行失败：${prior.reason ?? '原因未记下'}`;
  // 外部工具是工人中途要用的，做成没做成都回到原单叫他接着做；返回叫没叫得动。推送是做完以后的事，照旧直接结算。
  const what = Array.isArray(detail.files) ? '那次上传' : `用 ${String(detail.tool)}`;
  const handBack = (text: string): boolean => {
    const latest = run.tickets.latest(ticketId);
    if (detail.action !== EXTERNAL_TOOL_ACTION || !latest || latest.status === 'stop_requested' || run.tickets.get(ticketId)?.status === 'ended' || !run.tickets.session(latest.session_id).external_id) return false;
    requestSteer(run.options.ledger, { ticketId, source: 'card', fromDecision: true, op: `approval-result:${approvalId}`, text: `主人批准了${what}。${text}` });
    return true;
  };
  const settle = (back: boolean): void => {
    if (!back) { settleApproval(run, ticketId, approvalId); return; }
    run.update(ticketId); run.options.wakeEffects();
  };
  const fail = (reason: string): string => {
    const back = db.transaction(() => {
      db.prepare('UPDATE approvals SET exec_result=? WHERE id=?').run(JSON.stringify({ ok: false, reason }), approvalId);
      db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)").run(`approval-exec:${approvalId}`, ticketId, JSON.stringify({ type: 'approval_exec_failed', approval_id: approvalId, action: detail.action ?? row.action, title: `你批准的${label}没执行成功`, text: reason }), new Date().toISOString());
      recordReport(run.options.ledger, `approval-exec:${approvalId}`, ticketId, 'failed');
      return handBack('元替你执行时出错了，不知道做没做成，原始报错在下面。先查清楚到底做没做，别直接重做；查不清就如实写明。');
    })();
    settle(back);
    return `执行失败：${reason}`;
  };
  // 占位后崩溃/中断：动作可能已做了一半，不重跑，交给 Banz。
  if (prior?.ok === null) return fail('上次执行中断，结果未知，没有重试');
  const a = run.tickets.latest(ticketId);
  if (a && ['queued', 'starting', 'running', 'stop_requested', 'unknown'].includes(a.status)) throw new EffectDeferred('等工人停下后执行');
  const ticket = run.tickets.get(ticketId);
  if (ticket && isPaused(ticket, a)) throw new EffectDeferred('任务暂停着，继续以后等工人停下再执行');
  if (!ticket || ticket.status === 'ended') return fail('任务已结束，没有执行');
  const executor = executorFor(detail.action);
  if (!executor) return fail('没有可用的执行器');
  if (db.prepare('UPDATE approvals SET exec_result=? WHERE id=? AND executed_at IS NULL AND exec_result IS NULL').run(JSON.stringify({ ok: null, text: '执行中' }), approvalId).changes !== 1)
    throw new Error('执行占位失败');
  let text: string;
  const session = a ? run.tickets.session(a.session_id) : null;
  const verified = !!a && a.status === 'completed' && (() => {
    const criteria = criteriaOf(ticket.mandate); if (!criteria.length) return true;
    return passed(criteria, savedEvidence(run, a, ticket));
  })();
  const record = (payload: CorePushEvidence) => { const target = typeof detail.assignment_id === 'string' ? detail.assignment_id : a?.id; if (target) run.event(target, 'core_push', payload); };
  const tickets = run.tickets;
  // 上一轮可能本来就是被补话打断的，只认执行期间新来的停止。
  const signal = {
    get aborted() {
      const current = tickets.get(ticketId);
      const latest = tickets.latest(ticketId);
      return !current || current.status === 'ended' || latest?.id !== a?.id || latest?.status === 'stop_requested'
        || latest?.status === 'stopped' || latest?.cancel_kind !== a?.cancel_kind;
    },
  };
  try {
    // 批准（或自动批）之后主人才改成「禁止」的也不推；按作废收，任务照常结算。
    if (detail.action === 'push' && pushDenied(run)) throw new ApprovalExpired('推送在权限里设成了「禁止」，没推');
    text = await executor({ approval: row, signal, detail, ticket, dataDir: run.options.dataDir, session, verified, record });
  } catch (error) {
    if (error instanceof ApprovalExpired) {
      db.transaction(() => {
        db.prepare("UPDATE approvals SET status='expired',exec_result=? WHERE id=? AND status='approved'").run(JSON.stringify({ ok: false, expired: true, reason: error.message }), approvalId);
        resolveApprovalCards(run.options.ledger, approvalId, error.message);
      })();
      settleApproval(run, ticketId, approvalId);
      return error.message;
    }
    if (error instanceof ApprovalNotSent) {
      const reason = error.message;
      // 上传认得出是同一件事（网站和文件都写在卡上），留一次重做；点按钮这类只对当时那个页面算数，要重新批。
      const redo = Array.isArray(detail.files);
      const back = db.transaction(() => {
        const ok = handBack(redo ? '但没传成，什么都没发出去，原因在下面。重新打开那个网页，先不带 paths 调一次 browser_file_upload 关掉还开着的选择框（没开着会报错，不用管），再重新点开上传，用同样的文件调一次 browser_file_upload：这一次直接放行，不用再批。换文件、换网站、或者再传第二次，都要重新批。'
          : '但没做成，什么都没发出去，原因在下面。还需要就重新看一眼页面再调一次，会再问主人。');
        if (ok && redo) db.prepare('UPDATE approvals SET exec_result=? WHERE id=?').run(JSON.stringify({ ok: false, redo: true, reason } satisfies ExecResult), approvalId);
        else if (ok) expireApproval(run.options.ledger, approvalId, reason);
        return ok;
      })();
      if (!back) return fail(reason);
      settle(true);
      return `没有执行，交回工人：${reason}`;
    }
    return fail(error instanceof Error && error.message ? error.message : '执行器报错');
  }
  settle(db.transaction(() => {
    db.prepare('UPDATE approvals SET executed_at=?,exec_result=? WHERE id=?').run(new Date().toISOString(), JSON.stringify({ ok: true, text }), approvalId);
    return handBack('元已经替你做了这一次，别再做一遍；返回的内容在下面。接着做原来的任务。');
  })());
  return text;
}
// 工人已正常结束、任务在等 Banz 时，按落盘证据重新结算；其余情况（含被打断的那一轮，活没做完）只刷新看板。
function settleApproval(run: RunnerState, ticketId: string, approvalId: string): void {
  const a = run.tickets.latest(ticketId); const ticket = run.tickets.get(ticketId);
  if (a && ticket && a.status === 'completed' && !a.cancel_kind && ticket.status === 'waiting_user') report(run, a.id, '工人已结束', '', `approval-exec:${approvalId}`, savedEvidence(run, a, ticket), false);
  else run.update(ticketId);
}
