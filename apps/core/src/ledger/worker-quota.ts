import type { Assignment, Ticket, WorkerQuota } from '@yuan/shared';
import type { Ledger } from './db.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import { buildPack, type BriefPack } from '../workers/brief.ts';
import type { ModelPick } from '../workers/status.ts';
import { handoffText } from '../workers/takeover.ts';
import { newId } from './ids.ts';
import { Tickets } from './tickets.ts';
import { SteerError } from './steers.ts';
import { carrySteers } from './pause.ts';
import { resolveQuestionCards } from './inbox.ts';

export function assignmentQuota(ledger: Ledger, assignmentId: string): WorkerQuota | undefined {
  const row = ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='worker_quota' ORDER BY id DESC LIMIT 1").get(assignmentId) as { payload: string } | undefined;
  return row ? JSON.parse(row.payload) as WorkerQuota : undefined;
}
export function workerQuotaCard(ledger: Ledger, ticketId: string, assignmentId: string, quota: WorkerQuota, workers: string[]): void {
  ledger.db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)").run(`worker-quota:${assignmentId}`, ticketId, JSON.stringify({ type: 'worker_quota', assignment_id: assignmentId, ...quota, workers }), new Date().toISOString());
}
/** 撞限额停在「等你」的票：给停下的那一轮；不是这种就是 undefined。 */
export function quotaStopped(ledger: Ledger, ticket: Ticket): Assignment | undefined {
  const a = new Tickets(ledger).latest(ticket.id);
  return ticket.status === 'waiting_user' && a?.status === 'completed' && assignmentQuota(ledger, a.id) ? a : undefined;
}
/** 这张票元还能不能自己换一次人：停在额度上、额度卡没人动过、主人没点名非要这个工人、以前没因为额度换过人；专岗派的不归元换。能换就给停下的那一轮。 */
export function selfSwitch(ledger: Ledger, ticketId: string): Assignment | undefined {
  const ticket = new Tickets(ledger).get(ticketId); const a = ticket && quotaStopped(ledger, ticket);
  if (!a) return undefined;
  const m = JSON.parse(ticket.mandate) as { keep_worker?: boolean; for_ticket?: string };
  if (m.keep_worker || m.for_ticket !== undefined) return undefined;
  if (!ledger.db.prepare("SELECT 1 FROM inbox_items WHERE id=? AND status='open'").get(`worker-quota:${a.id}`)) return undefined;
  if (ledger.db.prepare("SELECT 1 FROM worker_events e JOIN assignments x ON x.id=e.assignment_id WHERE x.ticket_id=? AND e.kind='worker_quota_choice' AND json_extract(e.payload,'$.choice')='switch'").get(ticketId)) return undefined;
  return a;
}
/** 这张票用谁是主人定的（他换过人、或在额度卡上选过）：之后撞额度元不自己换。 */
export function ownerChoseWorker(ledger: Ledger, ticketId: string): void {
  ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.keep_worker',json('true')) WHERE id=?").run(ticketId);
}
/** 这张票换给某个工人时用哪个型号；没有就照那家模型页的默认。 */
export type ModelFor = (ticket: Ticket, was: string, to: string) => ModelPick | undefined;
// 按工人记在 mandate 里：在跑的要等停稳才换，中间重启也不丢；再换给同一个工人时盖掉上次的。
export function setSwitchModel(ledger: Ledger, ticketId: string, worker: string, pick: ModelPick | undefined): void {
  const { mandate } = ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(ticketId) as { mandate: string };
  const m = JSON.parse(mandate) as { switch_models?: Record<string, ModelPick> };
  if (!pick && !m.switch_models?.[worker]) return;
  ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...m, switch_models: { ...m.switch_models, [worker]: pick } }), ticketId);
}
// 停着的票（额度、暂停、受阻）换工人接着做：同票、同 worktree、同 Mandate，新 ACP Session。会话上下文带不过去，换成交接包写进 brief。
// 最新一轮换成了新工人的，resumeDueQuota 到点就不会再叫醒原来那个。看板和元的 takeover_task 都走这里。
export function switchWorker(ledger: Ledger, ticket: Ticket, a: Assignment, worker: string): void {
  ledger.db.transaction(() => {
    const t = new Tickets(ledger); const s = t.session(a.session_id); const sessionId = newId('ses'); const assignmentId = newId('asg');
    const { brief } = ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').get(ticket.id) as { brief: string | null };
    const pack: BriefPack = { ...brief ? JSON.parse(brief) as BriefPack : buildPack({ ownerTexts: [], preferences: '', taste: '', repoNotes: '', sops: [] }), switched: handoffText(ledger, ticket, true) };
    ledger.db.prepare('UPDATE tickets SET brief=? WHERE id=?').run(JSON.stringify(pack), ticket.id);
    ledger.db.prepare('INSERT INTO sessions(id,worker,node_id,cwd,branch,baseline,created_at) VALUES(?,?,?,?,?,?,?)').run(sessionId, worker, a.node_id, s.cwd, s.branch, s.baseline, new Date().toISOString());
    ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'queued')").run(assignmentId, ticket.id, sessionId, worker, a.node_id);
    carrySteers(ledger, ticket.id, assignmentId);
    t.effect(`quota-switch:worker-quota:${a.id}`, 'start_assignment', { ticketId: ticket.id, assignmentId, quotaSwitch: true });
    if (assignmentQuota(ledger, a.id)) t.event(a.id, 'worker_quota_choice', { choice: 'switch', worker });
    // 额度卡、恢复卡在 setState 里收。
    resolveQuestionCards(ledger, ticket.id);
    t.setState(ticket.id, 'running', null);
  })();
}
// 看板额度卡上的选择：只能换给出卡时列出来、现在也还配着的工人。
export function chooseWorkerQuota(ledger: Ledger, id: string, choice: 'wait' | 'switch', worker: string | undefined, registry: WorkersRegistry | undefined, modelFor?: ModelFor): string {
  return ledger.db.transaction(() => {
    const row = ledger.db.prepare('SELECT ref_id,body,status FROM inbox_items WHERE id=?').get(id) as { ref_id: string; body: string; status: string } | undefined;
    let card: { type?: string; assignment_id?: string; workers?: string[] } = {};
    try { card = JSON.parse(row?.body ?? '{}') as typeof card; } catch { /* 非本类卡拒绝。 */ }
    if (!row || card.type !== 'worker_quota' || !card.assignment_id) throw new SteerError(409, '额度卡已变化或已处理');
    const t = new Tickets(ledger);
    const prior = ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='worker_quota_choice'").get(card.assignment_id) as { payload: string } | undefined;
    const selected = JSON.stringify({ choice, ...(choice === 'switch' && { worker }) });
    if (prior) {
      if (prior.payload !== selected) throw new SteerError(409, '已记录另一个额度选择');
      return row.ref_id;
    }
    const ticket = t.get(row.ref_id); const a = ticket && quotaStopped(ledger, ticket);
    if (row.status !== 'open' || !ticket || a?.id !== card.assignment_id) throw new SteerError(409, '额度卡已变化或已处理');
    if (choice === 'switch') {
      if (!worker || worker === a.worker || !card.workers?.includes(worker) || !registry || !Object.hasOwn(registry.workers, worker)) throw new SteerError(409, '没有可换的工人');
      setSwitchModel(ledger, ticket.id, worker, modelFor?.(ticket, a.worker, worker));
      switchWorker(ledger, ticket, a, worker);
      ownerChoseWorker(ledger, ticket.id);
      return ticket.id;
    }
    t.event(a.id, 'worker_quota_choice', JSON.parse(selected));
    ownerChoseWorker(ledger, ticket.id);
    ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(id);
    return ticket.id;
  })();
}
