import type { AssistantMessage, ReportAbout, ReportTicket, Ticket } from '@yuan/shared';
import { actionLabel } from '@yuan/shared';
import { delegationPending, delegationResuming, questionOpen } from './delegations.ts';
import { assignmentQuota } from './worker-quota.ts';
import type { Ledger } from './db.ts';
import { resolveQuestionCards } from './inbox.ts';
import { recoveryCard } from './inbox-actions.ts';
import { coverOf } from './delivered.ts';
import { isPaused } from './pause.ts';
import { recordReport } from './reports.ts';
import { Tickets, planHeld, usedByMany } from './tickets.ts';
import { isChoice } from './worker-choices.ts';
export { planHeld };
import { ticketSignal } from '../feedback/index.ts';

/** 收下结果或已交回结果的受阻票。看板与聊天共用；调用方开事务。 */
export function acceptTicket(ledger: Ledger, id: string, session: string, at: string): boolean {
  const tickets = new Tickets(ledger);
  const ticket = tickets.get(id);
  if (!ticket || !canAcceptTicket(ledger, ticket)) return false;
  if (ticket.status === 'waiting_user') {
    const a = tickets.latest(id);
    tickets.setState(id, 'ended', 'done');
    // 主人自己收下的结果已当面确认，不再汇报一次「做完了」。
    const op = `ticket:${id}:${a?.id}:ended:done`;
    recordReport(ledger, op, id, 'done');
    ledger.db.prepare('UPDATE report_facts SET reported_at=? WHERE ticket_id=? AND reported_at IS NULL').run(Date.now(), id);
    ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE ref_id=? AND kind='alert' AND status='open'").run(id);
  }
  if (ledger.db.prepare("UPDATE tickets SET accepted_at=?,accepted_session=? WHERE id=? AND status='ended' AND accepted_at IS NULL").run(at, session, id).changes !== 1) return false;
  resolveQuestionCards(ledger, id);
  ticketSignal(ledger, id, 'result', 'accept');
  // 这一单用到的前几单是随它一起交的，收下它就一起收下。
  const { mandate } = ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(id) as { mandate: string };
  // 又被重新打开、还没结束的不算：主人看的是后一单，没看它现在停在哪。
  for (const input of (JSON.parse(mandate) as { inputs?: { ticket_id: string }[] }).inputs ?? []) if (tickets.get(input.ticket_id)?.status === 'ended') acceptTicket(ledger, input.ticket_id, session, at);
  return true;
}

// 停在核实（存疑或没过）的票有一张待处理的完成卡；主人看过说没问题，就按做完收下。
export function doubtCard(ledger: Ledger, ticket: Ticket): string | undefined {
  const a = new Tickets(ledger).latest(ticket.id);
  return ticket.status === 'waiting_user' && a ? recoveryCard(ledger, `completion:${a.id}`)?.id : undefined;
}
// 看实际账本等待项，不能把 waiting_user 当成仍有事等主人处理的证据。
export function acceptanceWaitReason(ledger: Ledger, ticket: Ticket): string | undefined {
  if (ticket.status !== 'waiting_user') return undefined;
  const waits: string[] = [];
  const approvals = ledger.db.prepare("SELECT action,detail FROM approvals WHERE ticket_id=? AND status='pending' ORDER BY rowid").all(ticket.id) as { action: string; detail: string }[];
  if (approvals.length) {
    const actions = approvals.map(a => {
      const detail = JSON.parse(a.detail) as { action?: string; categories?: string[] };
      return (detail.action ? [detail.action] : detail.categories ?? [a.action]).map(actionLabel).join('、');
    });
    waits.push(`待批审批：${actions.join('、')}`);
  }
  // 批了还没执行完的动作：这时收下，执行器会因「任务已结束」放弃，反倒冒出一张失败提醒。执行失败的不挡，由主人决定。
  const executing = ledger.db.prepare("SELECT p.detail FROM approvals p JOIN effects e ON e.op_id='approval-exec:'||p.id WHERE p.ticket_id=? AND p.status='approved' AND e.status IN ('pending','inflight') ORDER BY p.rowid").all(ticket.id) as { detail: string }[];
  if (executing.length) waits.push(`已批准的动作等元执行：${executing.map(row => { try { return actionLabel(String((JSON.parse(row.detail) as { action?: string }).action ?? '')); } catch { return '动作'; } }).join('、')}`);
  const a = new Tickets(ledger).latest(ticket.id);
  if (isPaused(ticket, a)) waits.push('暂停着，等主人点继续，还没做完');
  const quota = a && assignmentQuota(ledger, a.id);
  if (quota) waits.push(`等待额度：${quota.message}`);
  if (questionOpen(ledger, ticket.id)) waits.push('待答提问：等主人回答工人的问题');
  else if (delegationPending(ledger, ticket.id)) waits.push('提问处理中：元正在代答工人的问题');
  else if (delegationResuming(ledger, ticket.id)) waits.push('提问已回答，等工人继续');
  // 主人刚补的话还没转给工人：这时收下，补充会以「任务已结束」作废。
  else if (ledger.db.prepare("SELECT 1 FROM steers WHERE ticket_id=? AND status IN ('recorded','cancelling')").get(ticket.id)) waits.push('补充已记下，等转给工人接着做');
  return waits.length ? waits.join('；') : undefined;
}

function workerFinished(ledger: Ledger, ticket: Ticket): boolean {
  const a = new Tickets(ledger).latest(ticket.id);
  if (a?.status !== 'completed') return false;
  const stop = ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='stop' ORDER BY id DESC LIMIT 1").get(a.id) as { payload: string } | undefined;
  if (!stop) return false;
  const payload = JSON.parse(stop.payload) as { status?: string; reason?: string };
  return payload.status === 'completed' && payload.reason === 'end_turn';
}

export function canAcceptTicket(ledger: Ledger, ticket: Ticket): boolean {
  return ticket.accepted_at === null && ticket.branch_discarded_at === null && ticket.outcome !== 'failed' && ticket.outcome !== 'cancelled'
    && (ticket.status === 'ended' || (ticket.status === 'waiting_user'
      && acceptanceWaitReason(ledger, ticket) === undefined
      && (doubtCard(ledger, ticket) !== undefined || workerFinished(ledger, ticket))));
}
const unclaimed = (t: Ticket) => t.status === 'ended' && (t.outcome === 'done' || t.outcome === 'end') && t.accepted_at === null && t.branch_discarded_at === null;
const usedOf = (ledger: Ledger, rows: Ticket[]) => usedByMany(ledger, rows.filter(unclaimed).map(t => t.id));
// 被后面一单拿去用的票随那一单验收，清单里的票随终点票验收，都不单独等。
const awaiting = (ledger: Ledger, t: Ticket, used: (id: string) => string | undefined) => (unclaimed(t) && used(t.id) === undefined && !planHeld(ledger, t.id)) || (t.status === 'waiting_user' && canAcceptTicket(ledger, t));

/** 等主人验收的票：做完没收的，加已交回结果且没有实际等待项的受阻票。 */
export function awaitingTickets(ledger: Ledger): Ticket[] {
  // 交给 bot 的票不用主人验收。
  const rows = ledger.db.prepare("SELECT * FROM tickets WHERE status IN ('ended','waiting_user') AND accepted_at IS NULL AND bot_id IS NULL ORDER BY rowid").all() as Ticket[];
  const used = usedOf(ledger, rows);
  return rows.filter(t => awaiting(ledger, t, used));
}

type Refused = { ok: false; code: string; reason: string; already?: true };
/** 这张票现在收不了的原因：还在做、有事等主人、放弃了、失败了。合进来之前也看这个。 */
export function resultRefusal(ledger: Ledger, ticket: Ticket): Refused | undefined {
  if (ticket.status === 'open' || ticket.status === 'running') return { ok: false, code: 'running', reason: `「${ticket.title}」还在做，没做完不能验收。` };
  if (ticket.status === 'waiting_user' && !canAcceptTicket(ledger, ticket)) return { ok: false, code: 'waiting', reason: `「${ticket.title}」${acceptanceWaitReason(ledger, ticket) ?? '尚无工人正常完成的回执'}，暂不能验收。先 get_task 看具体情况。` };
  if (ticket.outcome === 'cancelled' || ticket.branch_discarded_at !== null) return { ok: false, code: 'abandoned', reason: `「${ticket.title}」已经放弃了，没有结果可验收。` };
  if (ticket.outcome === 'failed') return { ok: false, code: 'failed', reason: `「${ticket.title}」失败了，没有结果可验收。要接着做用 takeover_task。` };
  return undefined;
}

export type ChatAccept = { ok: true; ticket_id: string; title: string; doubt: boolean } | Refused;

/** 主人在聊天里明说收下：和看板验收同一套写法，另记一条审计，带他那句原话。 */
export function acceptFromChat(ledger: Ledger, input: { ticketId?: string; turnId: string; asked: string }): ChatAccept {
  const db = ledger.db; const session = `chat:${input.turnId}`;
  return db.transaction((): ChatAccept => {
    let ticket: Ticket | undefined;
    if (input.ticketId === undefined) {
      const all = awaitingTickets(ledger);
      if (all.length === 0) return { ok: false, code: 'none_awaiting', reason: '现在没有等验收的任务。' };
      if (all.length > 1) return { ok: false, code: 'ambiguous', reason: `有 ${all.length} 个任务等验收：${all.map(t => `「${t.title}」${t.id}`).join('、')}。带上 ticket_id 指明收哪个；看不出来就问主人。` };
      ticket = all[0];
    } else ticket = new Tickets(ledger).get(input.ticketId);
    if (!ticket) return { ok: false, code: 'not_found', reason: `账本里没有这个任务：${input.ticketId}。先 list_tasks 看清单号。` };
    if (ticket.bot_id) return { ok: false, code: 'bot_ticket', reason: '交给专岗的活不用验收' };
    const title = ticket.title;
    // 崩溃重放同一轮：这一轮已经收下过，照样算成。
    if (ticket.accepted_session === session) return { ok: true, ticket_id: ticket.id, title, doubt: false };
    if (ticket.accepted_at !== null) return { ok: false, code: 'already_accepted', reason: `「${title}」已经验收过了。`, already: true };
    const refused = resultRefusal(ledger, ticket);
    if (refused) return refused;
    const card = doubtCard(ledger, ticket);
    const at = new Date().toISOString();
    if (!acceptTicket(ledger, ticket.id, session, at)) throw new Error('验收写入失败');
    const audit = db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(at, 'task.accept', 'chat', ticket.id);
    db.prepare('INSERT INTO board_audit_details(audit_id,detail) VALUES(?,?)').run(audit.lastInsertRowid, JSON.stringify({ via: 'chat', turn_id: input.turnId, asked: input.asked, ...(card !== undefined && { completion_card: card }) }));
    return { ok: true, ticket_id: ticket.id, title, doubt: card !== undefined };
  })();
}

// 活交了、停在核实的那条汇报：和做完的一样是交代成果，不算中途。之后又让工人改过的，这条就过去了。
const HANDED = `r.op_id='ticket:'||r.ticket_id||':'||(SELECT id FROM assignments WHERE ticket_id=r.ticket_id ORDER BY rowid DESC LIMIT 1)||':waiting_user:null'
  AND EXISTS (SELECT 1 FROM inbox_items WHERE id='completion:'||(SELECT id FROM assignments WHERE ticket_id=r.ticket_id ORDER BY rowid DESC LIMIT 1))`;
/** 任务没结束时的中途汇报说到的票，各是哪一种；不是中途汇报就是空。搭车收口的开工没写进正文，不算说到。 */
export function reportAbout(ledger: Ledger, m: AssistantMessage): ReportAbout[] {
  if (m.inbound_ids.length && m.inbound_ids.every(isChoice))
    return (ledger.db.prepare('SELECT ticket_id FROM inbound WHERE id IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify(m.inbound_ids)) as string[]).map(id => ({ id, kind: 'choice' }));
  if (!m.inbound_ids.length || !m.inbound_ids.every(id => id.startsWith('report:'))) return [];
  const facts = ledger.db.prepare(`SELECT r.ticket_id,r.category IN ('blocked','needs_approval') AS waiting,(r.op_id LIKE 'ticket:%:ended:%' OR (${HANDED})) AS ended FROM report_batches b, json_each(b.fact_ids) f JOIN report_facts r ON r.id=f.value
    WHERE b.inbound_id IN (SELECT value FROM json_each(?)) AND (r.category<>'milestone' OR r.op_id LIKE 'ticket:%:ended:%') ORDER BY b.rowid,f.key`).all(JSON.stringify(m.inbound_ids)) as { ticket_id: string; waiting: number; ended: number }[];
  if (facts.some(f => f.ended)) return [];
  const waiting = new Set(facts.filter(f => f.waiting).map(f => f.ticket_id));
  return [...new Set(facts.map(f => f.ticket_id))].map(id => ({ id, kind: waiting.has(id) ? 'waiting' : 'progress' }));
}
/** 一条汇报里交代了成果的票（做完的、停在核实等他收不收的），和它们现在验收到哪。清单叫醒元的那一轮只在清单做完时挂终点票。 */
export function reportTickets(ledger: Ledger, inboundIds: readonly string[]): ReportTicket[] {
  const reports = inboundIds.filter(id => id.startsWith('report:'));
  const plans = inboundIds.filter(id => id.startsWith('plan:'));
  const rows = [
    ...reports.length ? ledger.db.prepare(`SELECT DISTINCT t.* FROM report_batches b, json_each(b.fact_ids) f JOIN report_facts r ON r.id=f.value JOIN tickets t ON t.id=r.ticket_id
      WHERE b.inbound_id IN (${reports.map(() => '?').join(',')}) AND (r.op_id LIKE 'ticket:%:ended:done' OR r.op_id LIKE 'ticket:%:ended:end' OR (${HANDED})) ORDER BY t.rowid`).all(...reports) as Ticket[] : [],
    ...plans.length ? ledger.db.prepare(`SELECT DISTINCT t.* FROM inbound i JOIN plan_steps s ON s.ticket_id=i.ticket_id JOIN plans p ON p.id=s.plan_id JOIN tickets t ON t.id=s.ticket_id
      WHERE i.id IN (${plans.map(() => '?').join(',')}) AND p.status='done' AND t.bot_id IS NULL AND NOT EXISTS (SELECT 1 FROM plan_steps o, json_each(o.after) a WHERE o.plan_id=s.plan_id AND a.value=s.key) ORDER BY t.rowid`).all(...plans) as Ticket[] : [],
  ];
  const used = usedOf(ledger, rows);
  // 一条汇报最多一张图：头一张有图的票的。
  let cover: ReportTicket['cover'];
  return rows.map((t) => {
    const own = cover ? undefined : cover = coverOf(ledger, t.id);
    return { id: t.id, title: t.title, state: t.accepted_at !== null ? 'accepted' : t.status === 'waiting_user' ? 'doubt' : awaiting(ledger, t, used) ? 'awaiting' : 'other', ...(own && { cover: own }) };
  });
}
