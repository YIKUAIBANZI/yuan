import { randomInt } from 'node:crypto';
import type { Approval, ChannelSendPayload, CoreEvent, InboxItem, PushTarget } from '@yuan/shared';
import { approvalMessage } from '../channels/approval-text.ts';
import type { Ledger } from './db.ts';
import { recordReport } from './reports.ts';
import { newId } from './ids.ts';
import { approvalApprovable } from './approval-executors.ts';
import { waitView } from '../episodes/waits.ts';
import { retryableEffect } from './effects.ts';
// 账本提交后才发事件；HTTP、Runner、恢复流程共用同一个通知出口。
const emitted = new WeakMap<Ledger, Map<string, string>>();
export function emitInbox(ledger: Ledger, emit: (event: CoreEvent) => void): void {
  pruneStaleRecoveryCards(ledger);
  let known = emitted.get(ledger);
  if (!known) {
    known = new Map();
    emitted.set(ledger, known);
  }
  for (const row of ledger.db.prepare('SELECT * FROM inbox_items ORDER BY rowid').all() as InboxRow[]) {
    const item = parseItem(ledger, row);
    const fingerprint = JSON.stringify(item);
    if (known.get(row.id) === fingerprint)
      continue;
    known.set(row.id, fingerprint);
    emit(row.status === 'open' ? {
      type: 'inbox.added', data: item
    } : {
      type: 'inbox.resolved', data: item
    });
  }
}
type InboxRow = {
  id: string;
  kind: InboxItem['kind'];
  ref_id: string | null;
  body: string;
  status: 'open' | 'resolved';
  created_at: string;
};
function parseItem(ledger: Ledger, row: InboxRow): InboxItem {
  let body: unknown;
  try {
    body = JSON.parse(row.body);
  }
  catch {
    body = row.body;
  }
  const approval = row.kind === 'approval' ? ledger.db.prepare('SELECT * FROM approvals WHERE id=?').get(row.ref_id) as Approval | undefined : undefined;
  let detail: unknown;
  if (approval) {
    try {
      detail = JSON.parse(approval.detail);
    }
    catch {
      detail = approval.detail;
    }
  }
  const recoveryBody = !!body && typeof body === 'object' && 'type' in body && body.type === 'completion_failed';
  // 只从账本关联任务名；question 的 ref_id 是 delegation，其他告警直接指向 Ticket。
  const ticketId = approval?.ticket_id ?? (row.kind === 'question'
    ? (ledger.db.prepare('SELECT ticket_id FROM delegations WHERE id=?').get(row.ref_id) as { ticket_id: string } | undefined)?.ticket_id
    : row.ref_id);
  const context = ticketId ? ledger.db.prepare('SELECT t.id AS ticket_id,t.title AS task_title,a.worker AS worker,s.cwd AS worktree,s.branch AS branch FROM tickets t LEFT JOIN assignments a ON a.ticket_id=t.id LEFT JOIN sessions s ON s.id=a.session_id WHERE t.id=? ORDER BY a.rowid DESC LIMIT 1').get(ticketId) as NonNullable<InboxItem['context']> | undefined : undefined;
  return {
    ...row, body,
    ...(approval && { approvable: approvalApprovable(approval, detail) && !lapsed(ledger, approval.ticket_id) }),
    ...(approval?.status === 'pending' && lapsed(ledger, approval.ticket_id) && { expired: '任务已经结束' }),
    ...(row.kind === 'alert' && row.status === 'open' && retryableEffect(ledger, row.ref_id) && { retryable: true as const }),
    // 推送卡：看板按 review 顺序渲染 diff，批准摘要已绑定 remote、ref、sha（detail 进 nonce 摘要）。
    ...(detail !== null && typeof detail === 'object' && 'push' in detail && detail.push !== null && typeof detail.push === 'object' && { push: detail.push as PushTarget }),
    ...(row.kind === 'alert' && body !== null && typeof body === 'object' && 'type' in body && body.type === 'watchdog' && 'rule' in body && typeof body.rule === 'string' && {
      watchdog: { rule: body.rule, last_event_at: 'last_event_at' in body && typeof body.last_event_at === 'string' ? body.last_event_at : null }
    }),
    ...(body !== null && typeof body === 'object' && 'type' in body && body.type === 'worker_quota' && 'workers' in body && Array.isArray(body.workers) && { quota: { workers: body.workers.filter((worker): worker is string => typeof worker === 'string') } }),
    ...(row.kind === 'wait' && { wait: waitView(ledger, row.ref_id) }),
    ...(row.kind === 'question' && { instruction: '回答只是补充，仍在原任务授权范围内，不能批准工人操作' }),
    // 核实没过只留收下、放弃：再改一次由元看证据去续，看改动在任务详情里。
    ...(recoveryBody && row.ref_id && { recovery: { ticket_id: row.ref_id, actions: [{ id: 'accept' as const, label: '收下' }, { id: 'abandon' as const, label: '放弃' }] } }), ...(context && { context }), ...(approval && {
      approval: {
        ...approval, detail
      }
    })
  };
}
export function listInbox(ledger: Ledger): InboxItem[] {
  pruneStaleRecoveryCards(ledger);
  return (ledger.db.prepare("SELECT * FROM inbox_items WHERE status='open' ORDER BY CASE kind WHEN 'approval' THEN 0 WHEN 'alert' THEN 1 WHEN 'wait' THEN 3 ELSE 2 END,rowid").all() as InboxRow[]).map(row => parseItem(ledger, row));
}
export function addApproval(ledger: Ledger, ticketId: string, action: string, detail: unknown): string {
  const id = newId('apr');
  const at = new Date().toISOString();
  const via = ledger.lastVia();
  // 聊天里批得了的（有执行器）才发短码消息；发了就不再进元的汇报，只通知一次。
  const code = via !== 'web' && approvalApprovable({ action, status: 'pending' }, detail) ? shortCode(ledger) : null;
  ledger.db.transaction(() => {
    ledger.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status,short_code) VALUES(?,?,?,?,'pending',?)").run(id, ticketId, action, JSON.stringify(detail), code);
    ledger.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'approval',?,?,'open',?)").run(newId('inb'), id, JSON.stringify(detail), at);
    if (code === null) { recordReport(ledger,`approval:${id}`,ticketId,'needs_approval'); return; }
    const title = (ledger.db.prepare('SELECT title FROM tickets WHERE id=?').get(ticketId) as { title: string } | undefined)?.title ?? '';
    const payload: ChannelSendPayload = { via, text: approvalMessage(code, { action, detail: JSON.stringify(detail) }, title), files: [], proactive: true, turn_id: null };
    ledger.enqueue([{ op: `approval-ask:${id}`, kind: 'channel_send', payload }]);
  })();
  return id;
}
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_DIGITS = '23456789';
// 工人审批和前台权限卡共用一个码池：主人回「批 K7」时两边不能有同一个码在等。
export function shortCode(ledger: Ledger): string {
  const codes = [...CODE_LETTERS].flatMap(letter => [...CODE_DIGITS].map(digit => letter + digit));
  while (codes.length) {
    const code = codes.splice(randomInt(codes.length), 1)[0] as string;
    if (!ledger.db.prepare("SELECT 1 FROM approvals WHERE short_code=? AND status='pending'").get(code)
      && !ledger.db.prepare("SELECT 1 FROM brain_permissions WHERE short_code=? AND status='pending'").get(code)) return code;
  }
  throw new Error('待批的短码用完了，先处理几张等你批的');
}
export function resolveApprovalCards(ledger: Ledger, id: string, reason: string): void {
  ledger.db.prepare("UPDATE inbox_items SET status='resolved',body=? WHERE kind='approval' AND ref_id=? AND status='open'").run(JSON.stringify({
    reason
  }), id);
}
/** 批了也没用了的卡：任务已经结束。拒绝还能点，只是收掉它。 */
export const lapsed = (ledger: Ledger, ticketId: string): boolean =>
  ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND status='ended'").get(ticketId) !== undefined;
/** 这张卡作废：不能再批，看板上收走。 */
export function expireApproval(ledger: Ledger, id: string, reason: string): void {
  ledger.db.prepare("UPDATE approvals SET status='expired',decided_at=COALESCE(decided_at,?),exec_result=? WHERE id=?").run(new Date().toISOString(), JSON.stringify({ ok: false, expired: true, reason }), id);
  resolveApprovalCards(ledger, id, reason);
}
/** 任务结束：外部工具还挂着的卡、批过还没重做的那一次，都不再算数。 */
export function expireToolApprovals(ledger: Ledger, ticketId: string): void {
  const rows = ledger.db.prepare("SELECT id FROM approvals WHERE ticket_id=? AND action='worker_permission' AND json_extract(detail,'$.action')='external_tool' AND (status='pending' OR (status='approved' AND json_extract(exec_result,'$.redo')=1))").all(ticketId) as { id: string }[];
  for (const { id } of rows) expireApproval(ledger, id, '任务已经结束');
}
export function cancelApprovals(ledger: Ledger, ticketId: string, only: string | null = null): void {
  const rows = ledger.db.prepare("SELECT * FROM approvals WHERE ticket_id=? AND status='pending' AND (? IS NULL OR action=?)").all(ticketId, only, only) as Approval[];
  for (const a of rows) {
    const reason = only === null ? '任务已停止，权限请求已取消' : '任务已结束，权限请求已取消';
    ledger.db.prepare("UPDATE approvals SET status='denied',decided_at=?,detail=? WHERE id=?").run(new Date().toISOString(), JSON.stringify({
      ...JSON.parse(a.detail), resolution_reason: reason
    }), a.id);
    resolveApprovalCards(ledger, a.id, reason);
  }
}
// 由收尾/补充的事务调用；只收口本票的问题，不碰审批与其他票。
export function resolveQuestionCards(ledger: Ledger, ticketId: string): void {
  ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE kind='question' AND status='open' AND ref_id IN (SELECT id FROM delegations WHERE ticket_id=?)").run(ticketId);
}

// 票结束了，看门狗那几张「可能卡住」「超预算」就过时了，留下结束那张交代。停在暂停时「超预算」留着：是它停的，等主人决定继不继续。
export function resolveWatchdogCards(ledger: Ledger, ticketId: string, paused = false): void {
  ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE kind='alert' AND ref_id=? AND status='open' AND json_extract(body,'$.type')='watchdog' AND NOT (? AND json_extract(body,'$.rule')='budget')").run(ticketId, paused ? 1 : 0);
}

// 票被补充恢复、切离 waiting_user 或进入终态时，旧的核实失败卡、额度卡、超预算卡已失效，随事务一并收口。
export function resolveRecoveryCards(ledger: Ledger, ticketId: string): void {
  ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE (id LIKE 'completion:%' OR id LIKE 'worker-quota:%' OR (kind='alert' AND json_extract(body,'$.type')='watchdog' AND json_extract(body,'$.rule')='budget')) AND status='open' AND ref_id=?").run(ticketId);
}

// 补充没转成、票还停在原来那一轮：记下补充时收走的卡再打开，不然停着却没有东西等他。
export function reopenRecoveryCards(ledger: Ledger, ticketId: string): void {
  ledger.db.prepare(`UPDATE inbox_items SET status='open' WHERE status='resolved' AND EXISTS (SELECT 1 FROM tickets WHERE id=? AND status='waiting_user')
    AND id IN (SELECT p.value||a.id FROM json_each('["completion:","worker-quota:"]') p, (SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1) a)`).run(ticketId, ticketId);
}

// 读前/广播前自愈：任何已脱离 waiting_user 或落后的旧代际 completion:* 恢复卡自动标成 resolved，防止僵尸毒丸卡堵死队列。
export function pruneStaleRecoveryCards(ledger: Ledger): number {
  const rows = ledger.db.prepare("SELECT id,ref_id,body FROM inbox_items WHERE status='open' AND id LIKE 'completion:%'").all() as { id: string; ref_id: string | null; body: string }[];
  let pruned = 0;
  for (const row of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(row.body); } catch { parsed = null; }
    const body = parsed && typeof parsed === 'object' ? parsed as { type?: string; assignment_id?: string } : null;
    if (!body || body.type !== 'completion_failed' || !body.assignment_id || !row.ref_id) continue;
    const ticket = ledger.db.prepare('SELECT status FROM tickets WHERE id=?').get(row.ref_id) as { status: string } | undefined;
    const latest = ledger.db.prepare('SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(row.ref_id) as { id: string } | undefined;
    if (!ticket || ticket.status !== 'waiting_user' || latest?.id !== body.assignment_id) {
      pruned += ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=? AND status='open'").run(row.id).changes;
    }
  }
  return pruned;
}

// lines 是验收里没过、存疑的那几条和篡改，core 生成，卡片照着说卡在哪。
export function completionCard(ledger: Ledger, ticketId: string, assignmentId: string, evidence: unknown, lines: string[] = []): void {
  ledger.db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)").run(`completion:${assignmentId}`,ticketId,JSON.stringify({type:'completion_failed',assignment_id:assignmentId,evidence,lines}),new Date().toISOString());
}
