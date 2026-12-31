import { lstatSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { InboundFile, Steer, SteerView } from '@yuan/shared';
import { recordFiles, saveInbox, withFileLines, withoutFileLines, type Upload } from '../agent/attachments.ts';
import type { Ledger } from './db.ts';
import { Tickets, ticketTransition } from './tickets.ts';
import { newId } from './ids.ts';
import { isPaused, isPausing } from './pause.ts';
import { resolveQuestionCards, resolveRecoveryCards } from './inbox.ts';
import { showAgain } from './task-panel.ts';
import { filesGone, saveVersion } from './kept.ts';
export class SteerError extends Error {
  readonly status: 400 | 404 | 409 | 413 | 502;
  constructor(status: 400 | 404 | 409 | 413 | 502, message: string) {
    super(message);
    this.status = status;
  }
}
export function workerSteerText(s: Steer): string {
  return s.source === 'router' && s.router_text !== null && s.router_text !== s.text
    ? `主人原话：${s.text}\n元的理解（仅供参考，以原话为准）：${s.router_text}` : s.text;
}
/** 主人自己在这张票上补过的话和他对提问的回答，旧的在前。按来路认：元代答、批准通知、核对意见、重试和继续时 core 拼的句子也记在这张表里，都不算他说的。 */
export function ownerSteers(ledger: Ledger, ticketId: string): Steer[] {
  return ledger.db.prepare(`SELECT * FROM steers WHERE ticket_id=? AND status NOT IN ('refused','blocked')
    AND (op_id LIKE 'steer:%' OR op_id LIKE 'steer-http%' OR op_id LIKE 'question-answer:%') ORDER BY rowid`).all(ticketId) as Steer[];
}
export function steerWording(s: Pick<Steer, 'status' | 'reason'>): string {
  switch (s.status) {
    case 'recorded':
    case 'cancelling': return '补充已记下';
    // 真工人 delivered 到 adopted 常只隔几毫秒，只显示当前段页面会跳过第二段；账本走过的段都列出来。
    case 'delivered': return '补充已记下 → 已转给工人';
    case 'adopted': return '补充已记下 → 已转给工人 → 工人已采纳';
    case 'blocked': return '补充超出授权，等你处理：可以批准或拒绝';
    case 'refused': return `补充已拒绝：${s.reason ?? '主人拒绝了'}；未转给工人`;
    case 'dropped': return '任务已停止，未转给工人';
    case 'failed': return s.reason?.includes('投递结果未知') ? `补充转交未确认：${s.reason}` : `补充未转给工人：${s.reason ?? '转交失败'}`;
  }
}
/** 不带仓库的票：同一个文件夹里有工人正在写的另一张票，返回它的标题。排着没开工的不算，免得两张互相等。 */
export function dirBusyWith(ledger: Ledger, ticketId: string): string | undefined {
  return ledger.db.prepare(`SELECT o.title FROM tickets t JOIN tickets o ON o.id<>t.id AND json_extract(o.mandate,'$.task_dir')=json_extract(t.mandate,'$.task_dir')
    WHERE t.id=? AND json_type(t.mandate,'$.repo')='null' AND (SELECT status FROM assignments WHERE ticket_id=o.id ORDER BY rowid DESC LIMIT 1) IN ('starting','running','stop_requested') LIMIT 1`).pluck().get(ticketId) as string | undefined;
}
// 给元的那句：补充记下之后工人会怎样。按 runner.sendSteer 的分支说，看板只显示上面的短语。
// 没仓库的票没有分支，做完也不核实，只说同一单，免得元转述成「已完成、重新核实」。
export function steerNext(ledger: Ledger, s: Steer, reopened: boolean): string | undefined {
  if (s.status !== 'recorded') return undefined;
  const plain = ledger.db.prepare("SELECT 1 FROM tickets WHERE id=? AND json_type(mandate,'$.repo')='null'").get(s.ticket_id) !== undefined;
  const other = dirBusyWith(ledger, s.ticket_id);
  if (other !== undefined) return `「${other}」正在同一个文件夹里做，它交了就接着改这份。`;
  if (reopened) return plain ? '这单已交付，现在重新打开：工人在同一单里接着做。' : '这单已完成，现在重新打开：工人在同一单、同一分支上接着做，做完重新核实。';
  const a = ledger.db.prepare('SELECT a.status, x.external_id FROM assignments a JOIN sessions x ON x.id=a.session_id WHERE a.id=?').get(s.assignment_id) as { status: string; external_id: string | null } | undefined;
  // 起不来在等重试的，和排着的一样：话随下一次开工带上。
  const retrying = a?.status === 'starting' && !a.external_id && ledger.db.prepare("SELECT 1 FROM effects WHERE kind='start_assignment' AND status IN ('pending','inflight') AND json_extract(payload,'$.assignmentId')=?").get(s.assignment_id) !== undefined;
  if (a?.status === 'queued' || retrying) return a.external_id ? `工人马上续跑：这句补充随这一轮一起交给它，还是同一单${plain ? '' : '、同一分支'}。` : '工人还没开工：这句补充随任务一起交给它。';
  if (!a?.external_id) return '这单没有能续上的工人会话，这句补充转不过去；要接着做，用 dispatch_task 带 continue_from 填这单的票号，新开一单接着它做。';
  const where = plain ? '同一单里' : '同一单、同一分支上';
  if (a.status === 'running' || a.status === 'starting') return `工人正在做：先打断这一步，再带着这句补充在${where}接着做。`;
  return `现在没有工人在跑：工人会在${where}接着做，先看这句补充。`;
}
const viewOf = (s: Steer, files: InboundFile[]): SteerView => ({
  id: s.id, text: withoutFileLines(s.text, files), ...(files.length > 0 && { attachments: files }), ...(s.router_text !== null && { router_text: s.router_text }), status: s.status, created_at: s.created_at, wording: steerWording(s)
});
/** 每张票最近 5 条，旧的在前。 */
export function steerViewsFor(ledger: Ledger, ticketIds: readonly string[]): Map<string, SteerView[]> {
  const rows = ledger.db.prepare(`SELECT * FROM (SELECT s.*,ROW_NUMBER() OVER (PARTITION BY s.ticket_id ORDER BY s.rowid DESC) AS n FROM steers s WHERE s.ticket_id IN (SELECT value FROM json_each(?))) ORDER BY n DESC`)
    .all(JSON.stringify(ticketIds)) as (Steer & { n: number })[];
  const recent = rows.filter((s) => s.n <= 5);
  const files = ledger.db.prepare('SELECT * FROM inbound_files WHERE inbound_id IN (SELECT value FROM json_each(?)) ORDER BY rowid').all(JSON.stringify(recent.map((s) => s.id))) as InboundFile[];
  const out = new Map<string, SteerView[]>();
  for (const s of recent) { const view = viewOf(s, files.filter((f) => f.inbound_id === s.id)); const list = out.get(s.ticket_id); if (list) list.push(view); else out.set(s.ticket_id, [view]); }
  return out;
}
/** 这张票的补话带来、现在还在收件夹里的文件（真实路径）。删了、忘了、换成链接了、同一路径后来被别的话占了的都不算。 */
export function steerFiles(ledger: Ledger, ticketId: string): string[] {
  const paths = ledger.db.prepare(`SELECT f.path FROM steers s JOIN inbound_files f ON f.inbound_id=s.id
    WHERE s.ticket_id=? AND s.status NOT IN ('refused','dropped','failed','blocked')
    AND NOT EXISTS (SELECT 1 FROM inbound_files n WHERE n.path=f.path AND n.rowid>f.rowid) ORDER BY f.rowid`).pluck().all(ticketId) as string[];
  return paths.flatMap((path) => {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return [];
    const real = realpathSync(path);
    return real === join(realpathSync(ledger.dataDir), 'workspace', 'inbox', basename(path)) ? [real] : [];
  });
}
/** 起过工人、会话号却空了：主人忘记时连会话一起删的。 */
export function sessionForgotten(ledger: Ledger, ticketId: string): boolean {
  const t = new Tickets(ledger); const a = t.latest(ticketId);
  return !!a?.started_at && t.session(a.session_id).external_id === null;
}
export function requestSteer(ledger: Ledger, input: {
  ticketId: string;
  text: string;
  /** 确定收下这句才落盘，路径按派活时的写法跟在话后面。 */
  uploads?: Upload[];
  routerText?: string;
  source: 'card' | 'router';
  op: string;
  // 回答入口自己只关闭对应问题卡，避免收口本票的其他提问。
  answeringQuestion?: boolean;
  // 仅由特权拒绝事务传入；终态任务的残留卡可拒绝，通知落 failed，绝不重开任务。
  rejectionApprovalId?: string;
  // 主人处理卡片带出来的话，不是他主动补的：暂停着就先留着，点继续时一起带上。
  fromDecision?: boolean;
  // 仅 steer_task 点名票号时传：做完的票接着做，同一会话同一分支，做完重新核实。
  reopen?: boolean;
}): Steer & {
  wording: string;
} {
  const db = ledger.db;
  const t = new Tickets(ledger);
  return db.transaction(() => {
    const prior = db.prepare('SELECT * FROM steers WHERE op_id=?').get(input.op) as Steer | undefined;
    if (prior)
      return {
        ...prior, wording: steerWording(prior)
      };
    const ticket = t.get(input.ticketId);
    if (!ticket)
      throw new SteerError(404, '任务不存在');
    const terminalRejection = ticket.status === 'ended' && input.rejectionApprovalId && db.prepare("SELECT 1 FROM approvals WHERE id=? AND ticket_id=? AND action='worker_permission' AND status='denied'").get(input.rejectionApprovalId, ticket.id);
    // 分支被丢弃的票没有 worktree 可续。
    const again = ticket.status === 'ended' && input.reopen && ticket.outcome === 'done' && !ticket.branch_discarded_at;
    if (ticket.status === 'ended' && !terminalRejection && !again)
      throw new SteerError(409, '任务已结束');
    const a = t.latest(ticket.id);
    // 重新打开也没有工人能接：票留在做完，补充记成没转到。
    const forgotten = again && sessionForgotten(ledger, ticket.id);
    const reopen = again && !forgotten;
    const routerText = input.source === 'router' ? input.routerText ?? null : null;
    // 补充不查词：地板动作在工人真执行命令时拦，这里一律记下转交。
    const status = terminalRejection || forgotten ? 'failed' : a?.status === 'stop_requested' && !isPausing(a) ? 'dropped' : 'recorded';
    const hold = status === 'recorded' && input.fromDecision && (isPaused(ticket, a) || isPausing(a));
    const reason = terminalRejection ? '任务已结束，拒绝通知未转给工人' : forgotten ? '工人的会话已经删了，要接着做得新开一单接它' : status === 'dropped' ? '任务已停止，未转给工人' : null;
    // 转不过去的补充不为它重开票：照旧算已结束。
    if (reopen && status !== 'recorded')
      throw new SteerError(409, '任务已结束');
    if (reopen) {
      const gone = filesGone(ledger, ticket);
      if (gone !== undefined) throw new SteerError(409, gone);
      saveVersion(ledger, ticket);
      ticketTransition('ended', 'open', { banz: true, withinMandate: true, outcome: 'done' });
      db.prepare('UPDATE tickets SET status=?,outcome=NULL,accepted_at=NULL,accepted_session=NULL,updated_at=? WHERE id=?').run('open', new Date().toISOString(), ticket.id);
      showAgain(ledger, { kind: 'task', id: ticket.id });
    }
    const id = newId('str'); const at = new Date().toISOString();
    const paths = (input.uploads ?? []).map((f) => saveInbox(ledger.dataDir, f.name, f.bytes));
    recordFiles(ledger, id, paths, at);
    db.prepare('INSERT INTO steers(id,ticket_id,source,text,router_text,status,assignment_id,reason,created_at,op_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, ticket.id, input.source, withFileLines(input.text, paths), routerText, status, a?.id ?? null, reason, at, input.op);
    if ((status === 'recorded' && !hold) || status === 'failed')
      t.effect(`steer:${id}`, 'send_steer', {
        steerId: id, ticketId: ticket.id, assignmentId: a?.id
      });
    if (status === 'recorded' && input.source === 'card' && !input.answeringQuestion)
      resolveQuestionCards(ledger, ticket.id);
    if (status === 'recorded' && !input.answeringQuestion)
      resolveRecoveryCards(ledger, ticket.id);
    const steer = db.prepare('SELECT * FROM steers WHERE id=?').get(id) as Steer;
    return {
      ...steer, wording: steerWording(steer)
    };
  })();
}
