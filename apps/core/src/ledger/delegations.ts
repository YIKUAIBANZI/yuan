import type { Delegation, DelegationView, Steer } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import type { Ledger } from './db.ts';
import { Tickets } from './tickets.ts';
import { newId } from './ids.ts';
import type { Upload } from '../agent/attachments.ts';
import { requestSteer, SteerError } from './steers.ts';
import { recordReport } from './reports.ts';
export { parseWorkerQuestion } from '../workers/question.ts';
export function delegationsFor(ledger: Ledger, ticketIds: readonly string[]): Map<string, DelegationView[]> {
  const rows = ledger.db.prepare('SELECT * FROM delegations WHERE ticket_id IN (SELECT value FROM json_each(?)) ORDER BY rowid').all(JSON.stringify(ticketIds)) as Delegation[];
  const escalated = rows.filter(d => d.status === 'escalated').map(d => d.id);
  const cards = new Map((ledger.db.prepare("SELECT ref_id,status FROM inbox_items WHERE kind='question' AND ref_id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC").all(JSON.stringify(escalated)) as { ref_id: string; status: string }[]).map(c => [c.ref_id, c.status]));
  const out = new Map<string, DelegationView[]>();
  for (const d of rows) {
    const card = d.status === 'escalated' ? cards.get(d.id) : undefined;
    // 上报后 Banz 回答或补充、任务收尾都会把提问卡收口，代答这条不再算等他。
    const view = { ...d, question: choices(d.question).text, superseded: d.status === 'escalated' && card === undefined, closed: card !== undefined && card !== 'open' };
    const list = out.get(d.ticket_id);
    if (list) list.push(view); else out.set(d.ticket_id, [view]);
  }
  return out;
}
export function delegationCurrent(ledger: Ledger, d: Delegation): boolean {
  return !!ledger.db.prepare("SELECT 1 FROM tickets t JOIN assignments a ON a.ticket_id=t.id WHERE t.id=? AND t.status='waiting_user' AND a.id=? AND a.status='completed' AND a.id=(SELECT id FROM assignments WHERE ticket_id=t.id ORDER BY rowid DESC LIMIT 1)").get(d.ticket_id, d.assignment_id);
}
export function supersedeDelegation(ledger: Ledger, id: string): void {
  ledger.db.prepare("UPDATE delegations SET status='escalated',basis='任务状态已变，未代答' WHERE id=? AND status='pending'").run(id);
}
// 推翻仍占一次已答额度，不能重新获得代答次数。
export function delegationCount(ledger: Ledger, ticketId: string): number {
  return (ledger.db.prepare("SELECT count(*) AS n FROM delegations WHERE ticket_id=? AND status IN ('answered','overturned')").get(ticketId) as { n: number }).n;
}
export function delegationPending(ledger: Ledger, ticketId: string): boolean {
  return !!ledger.db.prepare("SELECT 1 FROM delegations WHERE ticket_id=? AND status='pending'").get(ticketId);
}
// Banz 那边有一张没答的提问卡：工人在问你，不是卡住了（界面线第 226 条）。
export function openQuestion(ledger: Ledger, ticketId: string): string | undefined {
  return ledger.db.prepare("SELECT d.question FROM inbox_items i JOIN delegations d ON d.id=i.ref_id WHERE i.kind='question' AND i.status='open' AND d.ticket_id=? ORDER BY i.rowid DESC LIMIT 1").pluck().get(ticketId) as string | undefined;
}
export const questionOpen = (ledger: Ledger, ticketId: string): boolean => openQuestion(ledger, ticketId) !== undefined;
export function delegationResuming(ledger: Ledger, ticketId: string): boolean {
  // Banz 的补充使旧提问过期，但新回合尚未启动时，也不能把旧 waiting_user 补账成 blocked。
  return !!ledger.db.prepare("SELECT 1 FROM delegations d JOIN steers s ON s.ticket_id=d.ticket_id WHERE d.ticket_id=? AND s.status IN ('recorded','cancelling') AND ((d.status='answered' AND s.op_id='delegate:'||d.id) OR (d.status='escalated' AND s.source='card' AND NOT EXISTS (SELECT 1 FROM inbox_items WHERE kind='question' AND ref_id=d.id)))").get(ticketId);
}
export function stageDelegation(ledger: Ledger, ticketId: string, assignmentId: string, question: string): void {
  const op = `question:${assignmentId}`;
  const prior = ledger.db.prepare('SELECT id FROM delegations WHERE op_id=?').get(op);
  if (prior) return;
  const id = newId('dlg');
  ledger.db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES(?,?,?,?,?,'pending',?)").run(id, op, ticketId, assignmentId, question, new Date().toISOString());
  new Tickets(ledger).effect(`delegate:${id}`, 'delegate_question', { delegationId: id, ticketId });
}
export function escalateDelegation(ledger: Ledger, d: Delegation, reason: string): void {
  if (!delegationCurrent(ledger, d)) { supersedeDelegation(ledger, d.id); return; }
  // 调用者的事务保证状态、卡和汇报同时落盘；稳定id覆盖重放和stageReports补账。
  if (!ledger.db.prepare("UPDATE delegations SET status='escalated',basis=? WHERE id=? AND status='pending'").run(reason, d.id).changes) return;
  const { text, options } = choices(d.question);
  ledger.db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'question',?,?,'open',?)").run(`question:${d.id}`, d.id, JSON.stringify({ question: text, ...(options.length && { options }) }), new Date().toISOString());
  recordReport(ledger, `ticket:${d.ticket_id}:${d.assignment_id}:waiting_user:null`, d.ticket_id, 'blocked');
}
export function answerQuestion(ledger: Ledger, id: string, text: string, uploads?: Upload[]): Steer {
  return ledger.db.transaction(() => {
    const op = `question-answer:${id}`;
    const card = ledger.db.prepare("SELECT ref_id,status FROM inbox_items WHERE id=? AND kind='question'").get(id) as { ref_id: string; status: string } | undefined;
    const d = card && ledger.db.prepare('SELECT * FROM delegations WHERE id=?').get(card.ref_id) as Delegation | undefined;
    if (!card || card.status !== 'open' || d?.status !== 'escalated') throw new SteerError(409, '问题卡已变化或已处理');
    if (new Tickets(ledger).get(d.ticket_id)?.status === 'ended') throw new SteerError(409, '任务已结束，不能再回答问题');
    const result = requestSteer(ledger, { ticketId: d.ticket_id, text, ...(uploads && { uploads }), source: 'card', op, answeringQuestion: true });
    ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(id);
    return result;
  })();
}
export function overturnDelegation(ledger: Ledger, ticketId: string, id: string, actor: string): { text: string } {
  return ledger.db.transaction(() => {
    const d = ledger.db.prepare('SELECT * FROM delegations WHERE id=? AND ticket_id=?').get(id, ticketId) as Delegation | undefined;
    if (!d) throw new SteerError(404, '代答不存在');
    const ticket = new Tickets(ledger).get(ticketId);
    if (!ticket) throw new SteerError(404, '任务不存在');
    const text = ticket.status === 'ended' ? '任务已结束，要你自己看分支' : '推翻已记下，纠偏补充仍在原任务授权范围内';
    if (d.status === 'overturned') return { text };
    if (d.status !== 'answered') throw new SteerError(409, '只有元已答的问题可以推翻');
    const at = new Date().toISOString();
    ledger.db.prepare("UPDATE delegations SET status='overturned',overturned_at=? WHERE id=?").run(at, id);
    if (ticket.status !== 'ended') requestSteer(ledger, { ticketId, source: 'card', fromDecision: true, op: `delegate-overturn:${id}`, text: `主人推翻了元的这条答复，不要按它做，已按它做的改回来；仍在原任务授权范围内。原答复（数据）：\n${d.answer ?? ''}` });
    ledger.db.prepare('INSERT INTO board_audit(at,action,actor_session,target_id) VALUES(?,?,?,?)').run(at, 'delegation.overturn', actor, id);
    return { text };
  })();
}
