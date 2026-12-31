// 主人按的暂停、继续、换工人。暂停不加票状态：票停在 waiting_user，最新一轮是 stopped 且 cancel_kind='pause'。
import type { Assignment, TaskControl, Ticket } from '@yuan/shared';
import { unfinished } from '../workers/takeover.ts';
import { acceptanceWaitReason } from './accept.ts';
import type { Ledger } from './db.ts';
import { newId } from './ids.ts';
import { expireApproval, resolveQuestionCards, resolveWatchdogCards } from './inbox.ts';
import type { Tickets } from './tickets.ts';
import { quotaStopped, switchWorker } from './worker-quota.ts';

type Round = Pick<Assignment, 'status' | 'cancel_kind'> | undefined;
export const isLive = (a: Round): boolean => a !== undefined && ['queued', 'starting', 'running'].includes(a.status);
/** 请求发出去了，工人还没确认停下。 */
export const isPausing = (a: Round): boolean => a?.status === 'stop_requested' && a.cancel_kind === 'pause';
export const isPaused = (ticket: Pick<Ticket, 'status'>, a: Round): boolean => ticket.status === 'waiting_user' && a?.status === 'stopped' && a.cancel_kind === 'pause';

/** 停着、能在原票里换人的几种；在提问、代答、等审批的不算。 */
export function parked(ledger: Ledger, ticket: Ticket, a: Assignment | undefined): 'paused' | 'quota' | 'blocked' | undefined {
  if (!a || ticket.status !== 'waiting_user' || !['completed', 'stopped', 'failed'].includes(a.status)) return undefined;
  if (isPaused(ticket, a)) return 'paused';
  if (quotaStopped(ledger, ticket)) return 'quota';
  return acceptanceWaitReason(ledger, ticket) === undefined ? 'blocked' : undefined;
}
/** taken：没做成的票已经有人接手。 */
export function controlsOf(ledger: Ledger, ticket: Ticket, a: Assignment, taken: boolean): TaskControl[] {
  if (ticket.status === 'ended') return unfinished(ticket) && !taken ? ['switch'] : [];
  if (a.status === 'stop_requested') return isPausing(a) ? ['stop'] : [];
  if (isLive(a)) return ['pause', 'switch', 'stop'];
  const state = parked(ledger, ticket, a);
  return state === undefined ? ['stop'] : state === 'blocked' ? ['switch', 'stop'] : ['resume', 'switch', 'stop'];
}

/** 停下以后换给谁：跟停止请求一起落在 effects 里，重启后还在；改过主意的以最后一次为准。 */
export function switchTarget(ledger: Ledger, a: Assignment): string | undefined {
  if (!isPausing(a)) return undefined;
  return (ledger.db.prepare("SELECT json_extract(payload,'$.switchTo') AS worker FROM effects WHERE kind='send_cancel' AND json_extract(payload,'$.assignmentId')=? AND json_extract(payload,'$.switchTo') IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(a.id) as { worker: string } | undefined)?.worker;
}

/** 请求暂停；不在做的回 false。 */
export function requestPause(t: Tickets, op: string, ticketId: string, switchTo?: string): boolean {
  const { ledger } = t; const { db } = ledger;
  return db.transaction(() => {
    const a = t.latest(ticketId);
    if (!a || !isLive(a) || t.get(ticketId)?.status === 'ended') return false;
    db.prepare("UPDATE assignments SET cancel_kind='pause' WHERE id=?").run(a.id);
    t.transition(a.id, 'stop_requested');
    t.effect(op, 'send_cancel', { assignmentId: a.id, ticketId, ...(switchTo !== undefined && { switchTo }) });
    // 暂停前补的话留到继续时一起带上，不能反过来把刚停下的工人叫醒。
    db.prepare("UPDATE effects SET status='done',result=? WHERE kind='send_steer' AND status='pending' AND json_extract(payload,'$.ticketId')=?").run(JSON.stringify('主人暂停了，继续时带上'), ticketId);
    // 工人挂着等的权限请求随进程没了，继续后它会再要。外部工具由元代做、临时授权批了才放开，都不靠这个进程，卡留着。
    const live = db.prepare("SELECT id FROM approvals WHERE ticket_id=? AND status='pending' AND action='worker_permission' AND json_extract(detail,'$.action') IS NOT 'external_tool'").all(ticketId) as { id: string }[];
    for (const { id } of live) expireApproval(ledger, id, '任务暂停了，继续后工人还需要会再问');
    return true;
  })();
}

/** 工人确认停下（这一轮已经是 stopped）：要换人的当场换，否则停在暂停。换人目标用不了了也停在暂停。调用方开事务。 */
export function settlePaused(t: Tickets, a: Assignment, switchTo: string | undefined, canSwitch: (worker: string) => boolean): void {
  t.ledger.db.prepare("UPDATE steers SET status='recorded' WHERE ticket_id=? AND status='cancelling'").run(a.ticket_id);
  t.setState(a.ticket_id, 'waiting_user', null);
  resolveWatchdogCards(t.ledger, a.ticket_id, true);
  if (switchTo !== undefined && canSwitch(switchTo)) switchWorker(t.ledger, t.get(a.ticket_id) as Ticket, t.assignment(a.id), switchTo);
}

/** 从暂停或额度停下的地方接着做：同一个工人会话新开一轮；不是这两种回 false。 */
export function resumeParked(t: Tickets, ticketId: string): boolean {
  const { ledger } = t; const { db } = ledger;
  return db.transaction(() => {
    const ticket = t.get(ticketId); const a = t.latest(ticketId);
    const state = ticket && parked(ledger, ticket, a);
    if (!a || (state !== 'paused' && state !== 'quota')) return false;
    const next = newId('asg');
    db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'queued')").run(next, ticketId, a.session_id, a.worker, a.node_id);
    // 还没起过工人的那一轮，要交代的（比如核实没过的证据）原样带过来。
    const unsent = a.started_at === null ? db.prepare("SELECT payload FROM effects WHERE kind IN ('start_assignment','resume') AND json_extract(payload,'$.assignmentId')=? ORDER BY rowid DESC LIMIT 1").get(a.id) as { payload: string } | undefined : undefined;
    const steer = carrySteers(ledger, ticketId, next);
    t.effect(`owner-resume:${a.id}`, t.session(a.session_id).external_id ? 'resume' : 'start_assignment', { ...unsent && JSON.parse(unsent.payload) as object, assignmentId: next, ticketId, ownerResume: true, ...(steer && { steer: true }) });
    resolveQuestionCards(ledger, ticketId);
    t.setState(ticketId, 'running', null);
    return true;
  })();
}
/** 还没送到的补充挪到新的一轮；返回有没有。 */
export function carrySteers(ledger: Ledger, ticketId: string, assignmentId: string): boolean {
  return ledger.db.prepare("UPDATE steers SET status='recorded',assignment_id=? WHERE ticket_id=? AND status IN ('recorded','cancelling')").run(assignmentId, ticketId).changes > 0;
}
