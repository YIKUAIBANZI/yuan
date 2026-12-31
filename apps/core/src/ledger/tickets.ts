import type { Assignment, AssignmentStatus, TaskBot, TaskView, Ticket, TicketOutcome, TicketStatus, WaitingOn, WorkerActivity, WorkerEvent, WorkerEventsResponse, WorkerSession, Via } from '@yuan/shared';
import type { Config } from '../config.ts';
import type Database from 'better-sqlite3';
import type { Ledger } from './db.ts';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { LEDGER_ONLY_EVENT_KINDS, PROGRESS_EVENT_KINDS, COMPLETION_CRITERIA, testsNotRunText } from '@yuan/shared';
import { progressOf } from './worker-plan.ts';
import { recordWorkerReport, recordReport, classifyReport } from './reports.ts';
import { removeTicketTmp, uploadsDir } from '../workers/sandbox.ts';
import { workerName } from '../workers/task-dir.ts';
import { steerViewsFor } from './steers.ts';
import { delegationsFor, delegationPending, questionOpen } from './delegations.ts';
import { cancelApprovals, expireToolApprovals, resolveQuestionCards, resolveRecoveryCards, resolveWatchdogCards } from './inbox.ts';
import { newId } from './ids.ts';
import { withoutBlobs } from './blobs.ts';
import { ticketSignal } from '../feedback/index.ts';
import { assignmentQuota } from './worker-quota.ts';
import { canAcceptTicket } from './accept.ts';
import { assignmentActivity } from './activity.ts';
import { assignmentTransition } from './assignments.ts';
import { controlsOf, isPaused, isPausing, requestPause, resumeParked, switchTarget } from './pause.ts';
import type { AcceptanceCheck } from '../verify/index.ts';
import { handoverOf, successorOf, successors, unfinished } from '../workers/takeover.ts';
// 看板按 rev 决定要不要换上新视图、重取结果卡：内容没变就给同一个号，变了一定给更大的号。
let lastRev = 0;
const revs = new WeakMap<Database.Database, Map<string, { stamp: string; rev: number }>>();
const REVS_PER_RUN = 1e9;
/** 这次从几号发起。顺手把下次的起点记高一大截：只看系统时钟的话，时钟往回拨过再重启，号就变小，看板会不认新的。 */
function firstRev(db: Database.Database): number {
  const kept = db.prepare("SELECT value FROM settings WHERE key='task.rev'").pluck().get() as string | undefined;
  const first = Math.max(Number(kept ?? 0), Date.now());
  db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('task.rev',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(String(first + REVS_PER_RUN), new Date().toISOString());
  return first;
}
function revOf(db: Database.Database, id: string, content: unknown): number {
  const seen = revs.get(db) as Map<string, { stamp: string; rev: number }>;
  const stamp = createHash('sha1').update(JSON.stringify(content)).digest('base64');
  const prior = seen.get(id);
  if (prior?.stamp === stamp) return prior.rev;
  lastRev += 1;
  seen.set(id, { stamp, rev: lastRev });
  return lastRev;
}
// 一张票走了几步、最近五步是哪几条：事件只往后加（清理只删连着刷的思考，不改步数），记住数到哪条，下次接着数。
type Tally = { last: number; entries: number; previous: string; steps: number[] };
const tallies = new WeakMap<Database.Database, Map<string, Tally>>();
const IDS = '(SELECT value FROM json_each(?))';
function group<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) { const k = key(row); const list = out.get(k); if (list) list.push(row); else out.set(k, [row]); }
  return out;
}
const plain = ({ id, assignment_id, kind, payload, at }: WorkerEvent): WorkerEvent => ({ id, assignment_id, kind, payload, at });
type ToolUpdate = { title?: string; status?: string };
type BotRow = { id: string; name: string; conv: string; archived_at: string | null };
// list() 一次算好、单张查时现查的三样：谁拿了谁的产物、谁接了谁的手、票在哪个计划步。
type Across = { used: (id: string) => string | undefined; next: (id: string) => { id: string; worker: string } | undefined; plan: (id: string) => (PlanRef & { held: boolean }) | undefined };
const transitions: Record<TicketStatus, readonly TicketStatus[]> = { open: ['running', 'waiting_user', 'ended'], running: ['waiting_user', 'ended'], waiting_user: ['running', 'ended'], ended: [] };
export function ticketTransition(from: TicketStatus, to: TicketStatus, reopen?: { banz: boolean; withinMandate: boolean; outcome: TicketOutcome }): TicketStatus {
  if (from === 'ended' && to === 'open' && reopen?.banz && reopen.withinMandate && reopen.outcome === 'done') return to;
  if (!transitions[from].includes(to)) throw new Error(`非法 Ticket 转移 ${from} → ${to}`);
  return to;
}
// 没仓库的票：projectDir 是同一件事几单共用的目录，taskDir 是这一单的工作目录（项目目录本身或它下面的子目录）；joinedProject 是接进了已有的项目。
export type DispatchInput = { title: string; goal: string; repo?: string | null; taskDir?: string; projectDir?: string; joinedProject?: boolean; originVia?: Via; worker: string; threadId: string; nodeId: string; paths?: string[]; actions?: string[]; needsApproval?: string[]; preapproved?: string[]; pushRemote?: string; floorAllowed?: string[]; asked?: string; completion?: string[]; testsNotRun?: boolean; testsExemptReason?: string; srcEventIds?: string[]; acceptance?: AcceptanceCheck[]; allowTestEdits?: boolean; verifyLevel?: number; tools?: string[]; brief?: string; continueFrom?: ContinueFrom; inputs?: InputProduct[]; refs?: RefProduct[]; model?: string; effort?: string;
  /** bot 做元交来的活时派的：那张 bot 票的票号，工人的汇报出来后那张票才交回元。 */
  forTicket?: string;
  /** 主人点名要这个工人：额度用完也不自己换人，以后同类的活照着派。 */
  keepWorker?: boolean };
// 新票接着哪张票做：带仓库的从它的任务分支顶端起（runner 第一次开工时取作基线），不带仓库的在它的项目目录 dir 里做。
// worker、reason 只在接手没做成的票时有：上一个工人是谁、为什么没做完；看板的接管链和换人分隔靠它们。
export type ContinueFrom = { ticket_id: string; title: string; branch?: string; dir?: string; worker?: string; reason?: string };
// 新票要用的前几单产物：没仓库的给目录和文件的绝对路径，有仓库的给仓库和分支。派工时定死，工人按这份去拿。
export type InputProduct = { ticket_id: string; title: string; dir?: string; files?: string[]; repo?: string; branch?: string };
// 只借来参考的：take 是取用范围，files 给固定副本（from 是原件，sha256 是取用时的内容）；带仓库的来源记仓库和当时的提交。不进验收，也不定目录。
export type RefProduct = { ticket_id: string; title: string; take: string; at: string; accepted: boolean; excerpt?: string; files?: { name: string; path: string; from: string; sha256: string }[]; repo?: string; commit?: string };
/** 清单里的票只在清单做完、它又是终点票时才等验收；中间的票和重做前的旧票随终点票一起收。 */
export function planHeld(ledger: Ledger, ticketId: string): boolean {
  const row = ledger.db.prepare(`SELECT s.ticket_id=? AND p.status='done' AND NOT EXISTS (SELECT 1 FROM plan_steps o, json_each(o.after) a WHERE o.plan_id=s.plan_id AND a.value=s.key) AS terminal
    FROM plan_steps s JOIN plans p ON p.id=s.plan_id WHERE s.ticket_id=? OR s.redo_of=? OR EXISTS (SELECT 1 FROM json_each(s.old_tickets) o WHERE o.value=?) LIMIT 1`).get(ticketId, ticketId, ticketId, ticketId) as { terminal: number } | undefined;
  return row !== undefined && row.terminal !== 1;
}
/** 哪一单用掉了这一单：后面拿它的产物接着做的，或派它的那张专岗票（没仓库的，专岗看过就算）。那一单没做成或分支丢了就不算，这一单回到自己等验收。 */
const LIVE = "NOT (c.status='ended' AND c.outcome IN ('failed','cancelled')) AND c.branch_discarded_at IS NULL";
// 逐字照抄 tickets_uses 索引的条件（迁移 0079），不然又是每次把全部票的 mandate 解析一遍。
const USING = "CASE WHEN json_valid(mandate) THEN json_type(mandate,'$.inputs') IS NOT NULL OR json_type(mandate,'$.for_ticket') IS NOT NULL ELSE 1 END";
const using = (t: string) => USING.replaceAll('mandate', `${t}.mandate`);
const USES = `FROM (SELECT json_extract(i.value,'$.ticket_id') AS input,c.id,c.rowid AS n FROM tickets c, json_each(c.mandate,'$.inputs') i WHERE ${using('c')} AND ${LIVE}
  UNION ALL SELECT w.id,c.id,c.rowid FROM tickets w JOIN tickets c ON c.id=json_extract(w.mandate,'$.for_ticket') WHERE ${using('w')} AND json_type(w.mandate,'$.repo')='null' AND ${LIVE})`;
export function usedBy(ledger: Ledger, id: string): string | undefined {
  return (ledger.db.prepare(`SELECT id ${USES} WHERE input=? ORDER BY n DESC LIMIT 1`).get(id) as { id: string } | undefined)?.id;
}
/** 一次看很多张票时用：第一次问才扫一遍，之后查表。后写的覆盖先写的 = usedBy 的 ORDER BY n DESC LIMIT 1。ids 是会问到的那几张：别的票 mandate 坏了不连累它们。 */
export function usedByMany(ledger: Ledger, ids?: readonly string[]): (id: string) => string | undefined {
  let used: Map<string, string> | undefined;
  const only = ids ? `WHERE input IN ${IDS}` : '';
  return (id) => (used ??= new Map((ledger.db.prepare(`SELECT input,id ${USES} ${only} ORDER BY n`).all(...ids ? [JSON.stringify(ids)] : []) as { input: string; id: string }[]).map(r => [r.input, r.id]))).get(id);
}
type PlanRef = { id: string; key: string };
const HIDDEN_KINDS: ReadonlySet<string> = new Set(LEDGER_ONLY_EVENT_KINDS);
/** 任务卡上最近几步列的那几种。 */
const STEP_KINDS: ReadonlySet<string> = new Set(['tool_call', 'permission_denied', 'init_verified', 'init_rejected', 'stop', 'unknown']);
export class Tickets {
  readonly ledger: Ledger;
  private readonly defaultMode: Ticket['report_mode'];
  // 看板一次列几千张票，每张十来条查询；同一条 SQL 每张票都重新 prepare 比查询本身还贵。
  private readonly stmts = new Map<string, Database.Statement>();
  constructor(ledger: Ledger, report?: Pick<Config['report'], 'default_mode'>) { this.ledger = ledger; this.defaultMode = report?.default_mode ?? 'phase';
    if (!revs.has(ledger.db)) { revs.set(ledger.db, new Map()); lastRev = Math.max(lastRev, firstRev(ledger.db)); }
  }
  private q(sql: string): Database.Statement { let s = this.stmts.get(sql); if (!s) this.stmts.set(sql, s = this.ledger.db.prepare(sql)); return s; }
  get(id: string): Ticket | undefined { return this.q('SELECT * FROM tickets WHERE id = ?').get(id) as Ticket | undefined; }
  assignment(id: string): Assignment { const a = this.ledger.db.prepare('SELECT * FROM assignments WHERE id = ?').get(id) as Assignment | undefined; if (!a) throw new Error('Assignment 不存在'); return a; }
  latest(id: string): Assignment | undefined { return this.q('SELECT * FROM assignments WHERE ticket_id = ? ORDER BY rowid DESC LIMIT 1').get(id) as Assignment | undefined; }
  /** 这一单用到的前几单，连它们各自用到的一起往上找：这一单一动（派出、结束、验收），它们的看板状态跟着变。 */
  inputIds(id: string): string[] {
    return (this.ledger.db.prepare("WITH RECURSIVE up(id) AS (SELECT json_extract(i.value,'$.ticket_id') FROM tickets t, json_each(t.mandate,'$.inputs') i WHERE t.id=? UNION SELECT json_extract(i.value,'$.ticket_id') FROM up JOIN tickets t ON t.id=up.id, json_each(t.mandate,'$.inputs') i) SELECT id FROM up").all(id) as { id: string }[]).map(r => r.id);
  }
  setState(id: string, status: TicketStatus, outcome: TicketOutcome | null): void {
    this.ledger.db.transaction(() => {
      const ticket = this.get(id); if (!ticket) throw new Error('任务不存在');
      if (ticket.status !== status) ticketTransition(ticket.status, status);
      this.ledger.db.prepare('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?').run(status, outcome, new Date().toISOString(), id);
      if (status === 'ended') { resolveQuestionCards(this.ledger, id); resolveWatchdogCards(this.ledger, id); cancelApprovals(this.ledger, id, 'task_grant'); expireToolApprovals(this.ledger, id); }
      if (status !== 'waiting_user') resolveRecoveryCards(this.ledger, id);
    })();
  }
  session(id: string): WorkerSession { const s = this.q('SELECT * FROM sessions WHERE id = ?').get(id) as WorkerSession | undefined; if (!s) throw new Error('Session 不存在'); return s; }
  dispatch(op: string, input: DispatchInput): Ticket {
    const db = this.ledger.db;
    return db.transaction(() => {
      const prior = db.prepare('SELECT payload FROM effects WHERE op_id = ?').get(op) as { payload: string } | undefined;
      if (prior) { const ticket = this.get((JSON.parse(prior.payload) as { ticketId: string }).ticketId); if (!ticket) throw new Error('派工记录不完整'); return ticket; }
      const at = new Date().toISOString(); const ticketId = newId('tkt'); const sessionId = newId('ses'); const assignmentId = newId('asg');
      const card = `thr-${ticketId}`;
      for (const id of [input.threadId, card]) db.prepare('INSERT OR IGNORE INTO threads (id,title,status,updated_at) VALUES (?,?,?,?)').run(id, input.title, 'open', at);
      // 主人明说了的地板动作从 forbidden 挪进 floor_allowed，工人能做；asked 是他那句原话，卡上和汇报里照着念。
      const forbidden = ['push', 'merge', 'publish', 'external_send', 'credentials'].filter((a) => !input.floorAllowed?.includes(a));
      const said = { ...(input.floorAllowed?.length && { floor_allowed: input.floorAllowed }), ...(input.asked && { asked: input.asked }) };
      const mandate = input.taskDir !== undefined
        ? JSON.stringify({ src_event_ids: [...new Set(input.srcEventIds ?? [])], repo: null, task_dir: input.taskDir, ...(input.projectDir !== undefined && { project_dir: input.projectDir }), ...(input.joinedProject && { project_joined: true }), completion: [], allowed: ['task_dir_read_write'], forbidden, declared_actions: input.actions ?? [], needs_approval: input.needsApproval ?? [], ...said, ...(input.tools?.length && { tools: input.tools }), ...(input.continueFrom && { continue_from: input.continueFrom }), ...(input.inputs?.length && { inputs: input.inputs }), ...(input.refs?.length && { refs: input.refs }), ...(input.model && { model: input.model }), ...(input.effort && { effort: input.effort }), ...(input.forTicket && { for_ticket: input.forTicket }), ...(input.keepWorker && { keep_worker: true }) })
        : JSON.stringify({ src_event_ids: [...new Set(input.srcEventIds ?? [])], completion: input.completion ?? [...COMPLETION_CRITERIA], ...(input.testsExemptReason !== undefined ? { tests_not_run: 'repo_exempt', tests_not_run_reason: input.testsExemptReason } : input.testsNotRun === true ? { tests_not_run: 'repo_unconfigured' } : {}), repo: input.repo, allowed: ['worktree_read_write', 'test', 'local_commit'], forbidden, paths: input.paths ?? [], declared_actions: input.actions ?? [], needs_approval: input.needsApproval ?? [], ...(input.preapproved?.length && { preapproved: input.preapproved, push_remote: input.pushRemote ?? 'origin' }), ...said, ...(input.allowTestEdits === true && { allow_test_edits: true }), ...(input.verifyLevel !== undefined && { verify_level: input.verifyLevel }), ...(input.tools?.length && { tools: input.tools }), ...(input.continueFrom && { continue_from: input.continueFrom }), ...(input.inputs?.length && { inputs: input.inputs }), ...(input.refs?.length && { refs: input.refs }), ...(input.model && { model: input.model }), ...(input.effort && { effort: input.effort }), ...(input.forTicket && { for_ticket: input.forTicket }), ...(input.keepWorker && { keep_worker: true }) });
      db.prepare('INSERT INTO tickets (id,title,goal,status,mandate,origin_thread_id,created_at,updated_at,report_mode,origin_via,acceptance,brief) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(ticketId, input.title, input.goal, 'open', mandate, input.threadId, at, at, this.defaultMode, input.originVia ?? 'web', input.acceptance ? JSON.stringify(input.acceptance) : null, input.brief ?? null);
      for (const id of [input.threadId, card]) db.prepare('INSERT INTO subscriptions VALUES (?,?)').run(id, ticketId);
      db.prepare('INSERT INTO sessions (id,worker,node_id,created_at) VALUES (?,?,?,?)').run(sessionId, input.worker, input.nodeId, at);
      db.prepare('INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,?)').run(assignmentId, ticketId, sessionId, input.worker, input.nodeId, 'queued');
      this.effect(op, 'start_assignment', { assignmentId, ticketId });
      const ticket = this.get(ticketId); if (!ticket) throw new Error('任务写入失败'); return ticket;
    })();
  }
  effect(op: string, kind: string, payload: unknown): void {
    this.ledger.db.prepare('INSERT OR IGNORE INTO effects (id,op_id,kind,payload,status,next_at,created_at) VALUES (?,?,?,?,?,?,?)').run(newId('eff'), op, kind, JSON.stringify(payload), 'pending', new Date(0).toISOString(), new Date().toISOString());
  }
  transition(id: string, to: AssignmentStatus, error?: string): void {
    const a = this.assignment(id); assignmentTransition(a.status, to);
    this.ledger.db.prepare('UPDATE assignments SET status=?,error=COALESCE(?,error),ended_at=? WHERE id=?').run(to, error ?? null, ['completed', 'failed', 'stopped', 'unknown'].includes(to) ? new Date().toISOString() : null, id);
  }
  event(id: string, kind: string, payload: unknown): WorkerEvent {
    const db = this.ledger.db;
    return db.transaction(() => {
      const inserted = db.prepare('INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,?,?,?)').run(id, kind, JSON.stringify(payload, withoutBlobs), new Date().toISOString());
      db.prepare('UPDATE assignments SET last_event_seq=? WHERE id=?').run(inserted.lastInsertRowid, id);
      const event = db.prepare('SELECT * FROM worker_events WHERE id=?').get(inserted.lastInsertRowid) as WorkerEvent;
      const ticket = this.get(this.assignment(id).ticket_id);
      if (ticket) recordWorkerReport(this.ledger, event, ticket);
      return event;
    })();
  }
  workerEventCursor(): number {
    return (this.ledger.db.prepare('SELECT COALESCE(MAX(id),0) AS cursor FROM worker_events').get() as { cursor: number }).cursor;
  }
  eventsAfter(after: number, limit: number): WorkerEventsResponse {
    const kinds = PROGRESS_EVENT_KINDS.map(() => '?').join(',');
    // 在筛选后的序列上分页；进展只选该 assignment 的最新 id，不能在每页内做压缩。
    const rows = this.ledger.db.prepare(`SELECT e.* FROM worker_events e WHERE e.id > ? AND e.kind NOT IN (${LEDGER_ONLY_EVENT_KINDS.map(() => '?').join(',')}) AND
      (e.kind NOT IN (${kinds}) OR NOT EXISTS
        (SELECT 1 FROM worker_events newer WHERE newer.assignment_id=e.assignment_id AND newer.id>e.id AND newer.kind IN (${kinds})))
      ORDER BY e.id ASC LIMIT ?`).all(after, ...LEDGER_ONLY_EVENT_KINDS, ...PROGRESS_EVENT_KINDS, ...PROGRESS_EVENT_KINDS, limit + 1) as WorkerEvent[];
    const events = rows.slice(0, limit);
    return { events, next_after: rows.length > limit ? events.at(-1)?.id ?? null : null };
  }
  /** 展开全部：固定首张快照上界，跨本票所有 Assignment，保留落盘的每个碎片。 */
  eventsForTicket(ticketId: string, after: number, limit: number, through = this.workerEventCursor()): WorkerEventsResponse {
    const rows = this.ledger.db.prepare(`SELECT e.* FROM worker_events e JOIN assignments a ON a.id=e.assignment_id
      WHERE a.ticket_id=? AND e.id>? AND e.id<=? AND e.kind NOT IN (${LEDGER_ONLY_EVENT_KINDS.map(() => '?').join(',')}) ORDER BY e.id LIMIT ?`).all(ticketId, after, through, ...LEDGER_ONLY_EVENT_KINDS, limit + 1) as WorkerEvent[];
    const events = rows.slice(0, limit);
    return { events, through, next_after: rows.length > limit ? events.at(-1)?.id ?? null : null };
  }
  cancel(op: string, ticketId: string): { text: string; already?: true } {
    const result = this.ledger.db.transaction((): { text: string; already?: true } => {
      const a = this.latest(ticketId); if (!a) throw new Error('任务不存在');
      this.ledger.db.prepare("UPDATE steers SET status='dropped',reason='任务已停止，未转给工人' WHERE ticket_id=? AND status IN ('recorded','cancelling','blocked')").run(ticketId);
      cancelApprovals(this.ledger,ticketId);
      if (isPausing(a)) {
        // 正在暂停时改成停止：以停止为准，工人确认后按停止收尾。
        this.ledger.db.prepare("UPDATE assignments SET cancel_kind='user' WHERE id=?").run(a.id);
        this.effect(op, 'send_cancel', { assignmentId: a.id, ticketId });
        ticketSignal(this.ledger, ticketId, 'ticket', 'cancel');
        return { text: '已请求停止' };
      }
      if (a.status === 'stop_requested') return { text: '停止请求已记录' };
      const over = ['completed', 'stopped', 'failed'].includes(a.status);
      // 工人已经停了、票还没结束：不管票停在哪个状态，后面都没人再推它，当场收掉。
      if (over && this.get(ticketId)?.status !== 'ended') {
        this.setState(ticketId, 'ended', 'cancelled');
        const ticket = this.get(ticketId);
        if (ticket) recordReport(this.ledger,`ticket:${ticketId}:${a.id}:ended:cancelled`,ticketId,classifyReport({source:'ticket',status:'ended',outcome:'cancelled'}));
        ticketSignal(this.ledger, ticketId, 'ticket', 'cancel');
        return { text: '已确认停止' };
      }
      if (over) {
        resolveQuestionCards(this.ledger, ticketId);
        resolveRecoveryCards(this.ledger, ticketId);
        return { text: '任务已经结束，无运行中的工人', already: true };
      }
      this.ledger.db.prepare("UPDATE assignments SET cancel_kind='user' WHERE id=?").run(a.id);
      this.transition(a.id, 'stop_requested');
      this.effect(op, 'send_cancel', { assignmentId: a.id, ticketId });
      ticketSignal(this.ledger, ticketId, 'ticket', 'cancel');
      return { text: '已请求停止' };
    })();
    // 调用者可能仍在外层事务内；微任务里重查已提交的 Ticket 状态。
    queueMicrotask(() => this.releaseTmp(ticketId));
    return result;
  }
  /** 主人按暂停；switchTo 是停下以后换给谁。不在做的回 false。 */
  pause(op: string, ticketId: string, switchTo?: string): boolean { return requestPause(this, op, ticketId, switchTo); }
  /** 主人按继续；不是暂停或额度停下的回 false。 */
  resume(ticketId: string): boolean { return resumeParked(this, ticketId); }
  releaseTmp(ticketId: string): void {
    try {
      if (this.get(ticketId)?.status !== 'ended') return;
      const active = this.ledger.db.prepare("SELECT id FROM tickets WHERE id<>? AND status<>'ended'").all(ticketId) as { id: string }[];
      if (active.some((t) => t.id.slice(-8).toLowerCase() === ticketId.slice(-8).toLowerCase())) return;
      removeTicketTmp(ticketId);
      rmSync(uploadsDir(this.ledger.dataDir, ticketId), { recursive: true, force: true });
    } catch (error) {
      try { const a = this.latest(ticketId); if (a) this.event(a.id,'tmp_cleanup_failed',{ reason: error instanceof Error ? error.message : String(error) }); }
      catch { /* DB 已关闭等错误不能让清理影响任务结果。 */ }
    }
  }
  view(id: string): TaskView | undefined {
    return this.views([id], {
      used: (t) => usedBy(this.ledger, t),
      next: (t) => successorOf(this.ledger, t),
      plan: (t) => {
        const plan = this.q('SELECT plan_id AS id,key FROM plan_steps WHERE ticket_id=? OR redo_of=? OR EXISTS (SELECT 1 FROM json_each(old_tickets) o WHERE o.value=?) ORDER BY rowid LIMIT 1').get(t, t, t) as PlanRef | undefined;
        return plan && { ...plan, held: planHeld(this.ledger, t) };
      },
    })[0];
  }
  /** 一批票要用的行一次取齐，在内存里拼。只有还在等主人、在跑的票另查几条，它们不随历史增长。 */
  private views(ids: string[], across: Across): TaskView[] {
    const all = <T>(sql: string, ...params: unknown[]) => this.q(sql).all(...params) as T[];
    const json = JSON.stringify(ids);
    const tickets = new Map(all<Ticket>(`SELECT * FROM tickets WHERE id IN ${IDS}`, json).map(t => [t.id, t]));
    const runs = group(all<Assignment>(`SELECT * FROM assignments WHERE ticket_id IN ${IDS} ORDER BY rowid`, json), a => a.ticket_id);
    const latest = [...runs.values()].map(list => list.at(-1) as Assignment);
    const latestJson = JSON.stringify(latest.map(a => a.id));
    const sessions = new Map(all<WorkerSession>(`SELECT * FROM sessions WHERE id IN ${IDS}`, JSON.stringify(latest.map(a => a.session_id))).map(s => [s.id, s]));
    const done = all<{ kind: string; assignment: string; result: unknown }>(`SELECT kind,json_extract(payload,'$.assignmentId') AS assignment,CASE kind WHEN 'send_cancel' THEN json_extract(result,'$') END AS result
      FROM effects WHERE status='done' AND kind IN ('start_assignment','resume','send_cancel') AND json_extract(payload,'$.assignmentId') IN ${IDS}`, latestJson);
    const sent = new Set(done.filter(e => e.kind !== 'send_cancel').map(e => e.assignment));
    const cancelled = new Set(done.filter(e => e.result === '已送达工人').map(e => e.assignment));
    // 步数和最近五步只看 kind，一趟走索引数完；正文只取要显示的那几条。
    const { db } = this.ledger;
    let counted = tallies.get(db);
    if (!counted) tallies.set(db, counted = new Map());
    const tally = new Map(ids.map(id => [id, { ...(counted.get(id) ?? { last: 0, entries: 0, previous: '', steps: [] }) }]));
    for (const e of all<{ ticket: string; id: number; kind: WorkerEvent['kind'] }>('SELECT f.key AS ticket,e.id,e.kind FROM json_each(?) f CROSS JOIN assignments a ON a.ticket_id=f.key CROSS JOIN worker_events e ON e.assignment_id=a.id AND e.id>f.value ORDER BY e.id',
      JSON.stringify(Object.fromEntries([...tally].map(([id, t]) => [id, t.last]))))) {
      const t = tally.get(e.ticket) as Tally;
      t.last = e.id;
      if (STEP_KINDS.has(e.kind)) t.steps = [...t.steps.slice(-4), e.id];
      if (HIDDEN_KINDS.has(e.kind)) continue;
      // 连着的几段话、几段思考算一步。
      if (!(e.kind === 'message_chunk' || e.kind === 'thought') || t.previous !== e.kind) t.entries += 1;
      t.previous = e.kind;
    }
    // 事务里看到的事件可能回滚，回滚后同一个 id 会给别的事件用。
    if (!db.inTransaction) for (const [id, t] of tally) counted.set(id, t);
    const tail = group(all<WorkerEvent & { ticket: string }>(`SELECT e.id,e.assignment_id,e.kind,e.payload,e.at,a.ticket_id AS ticket FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE e.id IN ${IDS} ORDER BY e.id`, JSON.stringify([...tally.values()].flatMap(t => t.steps))), e => e.ticket);
    const events = this.withLatestUpdates([...tail.values()].flat());
    const moving = latest.filter(a => tickets.get(a.ticket_id)?.status !== 'ended');
    const plans = new Map(all<{ assignment_id: string; payload: string }>(`SELECT assignment_id,payload FROM worker_events WHERE id IN (SELECT MAX(id) FROM worker_events WHERE assignment_id IN ${IDS} AND kind='plan' GROUP BY assignment_id)`,
      JSON.stringify(moving.map(a => a.id))).map(r => [r.assignment_id, r.payload]));
    const steers = steerViewsFor(this.ledger, ids);
    const delegations = delegationsFor(this.ledger, ids);
    const bots = [...tickets.values()].some(t => t.bot_id)
      ? new Map(all<BotRow>("SELECT b.id,b.name,c.id AS conv,c.archived_at FROM bots b JOIN conversations c ON c.bot_id=b.id AND c.kind='bot'").map(b => [b.id, b])) : new Map<string, BotRow>();
    // 接手链往前走到头：链上的票不一定在这一批里。
    const ancestors = [...tickets.values()].some(t => handoverOf(t.mandate))
      ? new Map(all<{ id: string; mandate: string }>(`WITH RECURSIVE up(id) AS (SELECT value FROM json_each(?) UNION SELECT json_extract(t.mandate,'$.continue_from.ticket_id') FROM up JOIN tickets t ON t.id=up.id WHERE json_extract(t.mandate,'$.continue_from.worker') IS NOT NULL)
          SELECT t.id,t.mandate FROM up JOIN tickets t ON t.id=up.id`, json).map(t => [t.id, t.mandate])) : new Map<string, string>();
    // 结果卡另读审批、交回的事实和产物；它们变了，视图本身可能一个字没变，也得换号。
    const extra = new Map<string, unknown[]>();
    for (const sql of [
      `SELECT ticket_id AS ticket,group_concat(id||':'||status||':'||coalesce(decided_at,'')) AS mark FROM approvals WHERE ticket_id IN ${IDS} GROUP BY ticket_id`,
      `SELECT ticket_id AS ticket,COUNT(*)||':'||MAX(rowid) AS mark FROM inbound WHERE ticket_id IN ${IDS} GROUP BY ticket_id`,
      `SELECT ticket_id AS ticket,COUNT(*)||':'||MAX(rowid)||':'||COUNT(archived_at) AS mark FROM agent_files WHERE ticket_id IN ${IDS} GROUP BY ticket_id`,
    ]) for (const r of all<{ ticket: string; mark: string }>(sql, json)) extra.set(r.ticket, [...extra.get(r.ticket) ?? [], r.mark]);

    return ids.flatMap((id): TaskView[] => {
      const ticket = tickets.get(id);
      if (!ticket) return [];
      const list = runs.get(id) ?? [];
      const a = list.at(-1);
      const finish = (view: Omit<TaskView, 'rev'>): TaskView => ({ ...view, rev: revOf(this.ledger.db, id, [view, ticket, list, extra.get(id)]) });
      if (!a) return ticket.bot_id ? [finish(this.botView(ticket, bots.get(ticket.bot_id) as BotRow, across.plan(id)))] : [];
      const session = sessions.get(a.session_id);
      if (!session) throw new Error('Session 不存在');
      const stop = a.status === 'stop_requested' || a.status === 'stopped';
      const delivered = session.external_id !== null && sent.has(a.id);
      const mandate = JSON.parse(ticket.mandate) as { repo?: string | null; tests_not_run?: string; tests_not_run_reason?: string; tools?: string[] };
      // 催着改的那一轮没做成、照上一轮的交付：对外是交付了，不是失败。
      const shown = a.status === 'failed' && ticket.outcome === 'done' ? 'completed' : a.status;
      const pausing = isPausing(a); const paused = isPaused(ticket, a);
      const wording = pausing || paused ? { recorded: '暂停请求已记录', delivered: cancelled.has(a.id) ? '已送达工人' : null, confirmed: paused ? '已暂停' : '正在暂停' }
        : stop ? { recorded: '停止请求已记录', delivered: cancelled.has(a.id) ? '已送达工人' : null, confirmed: a.status === 'stopped' ? '已确认停止' : null }
        : { recorded: '任务已记下', delivered: delivered ? `已交给 ${workerName(this.ledger, a.worker)}` : null, confirmed: shown === 'completed' ? (ticket.outcome === 'done' ? (mandate.repo === null ? '工人已交付' : '已确认完成') : '工人已结束') : a.status === 'failed' ? '任务失败' : a.status === 'unknown' ? '工人状态未知' : a.status === 'running' ? '工人已开工' : null };
      const waiting_on: WaitingOn | undefined = ticket.status !== 'waiting_user' || pausing ? undefined : paused ? 'paused' : delegationPending(this.ledger,id) ? 'delegating' : questionOpen(this.ledger,id) ? 'question' : 'blocked';
      if (waiting_on && !paused) wording.confirmed = waiting_on === 'delegating' ? '工人提了问题，元在看' : waiting_on === 'question' ? '工人在问你问题，等你回答' : '卡住了，等你处理';
      const quota = ticket.status === 'waiting_user' ? assignmentQuota(this.ledger, a.id) : undefined;
      if (quota) wording.confirmed = quota.message;
      const notRun = testsNotRunText(mandate);
      if (a.status === 'completed' && notRun) wording.confirmed += `；${notRun}`;
      // 只有还在等验收的票才看；已收下的票后来被拿去用也不用改口。
      const used_by = ticket.status === 'ended' && (ticket.outcome === 'done' || ticket.outcome === 'end') && ticket.accepted_at === null && ticket.branch_discarded_at === null ? across.used(id) : undefined;
      const plan = across.plan(id);
      // 接管链：这张接手了谁、往前一路是哪些工人；没做成的票被谁接手了。
      const handover = handoverOf(ticket.mandate);
      const taken = unfinished(ticket) ? across.next(id) : undefined;
      let chain: string[] | undefined;
      if (handover) {
        chain = [a.worker];
        const seen = new Set<string>();
        for (let cur: string | undefined = id; cur !== undefined && !seen.has(cur);) {
          seen.add(cur);
          const mine: string | undefined = ancestors.get(cur);
          const h = mine === undefined ? undefined : handoverOf(mine);
          if (!h) break;
          chain.unshift(h.worker);
          cur = ancestors.has(h.ticket_id) ? h.ticket_id : undefined;
        }
      }
      const activity = ticket.status === 'waiting_user' ? undefined : this.activity(a);
      // 结束的票不算：看板画满圈。
      const progress = ticket.status === 'ended' ? undefined : progressOf(plans.get(a.id));
      const started_at = list.reduce<string | null>((min, r) => r.started_at !== null && (min === null || r.started_at < min) ? r.started_at : min, null);
      const switching_to = switchTarget(this.ledger, a);
      return [finish({ controls: controlsOf(this.ledger, ticket, a, taken !== undefined), ...(pausing && { pausing }), ...(switching_to !== undefined && { switching_to }), ...(started_at !== null && { started_at }), ...(activity && { activity }), ...(progress && { progress }), ...(handover && { handover: { from: handover.ticket_id, worker: handover.worker, reason: handover.reason }, chain }), ...(taken && { taken_over_by: taken }),
        ...(ticket.status === 'waiting_user' && { can_accept: canAcceptTicket(this.ledger, ticket) }), ...(plan && { plan }), ...(mandate.tools?.length && { tools: mandate.tools }), ...(quota && { worker_quota: quota }), ...(waiting_on && { waiting_on }), ...(used_by && { used_by }), id, event_entry_count: (tally.get(id) as Tally).entries, report_mode: ticket.report_mode, assignment_ids: list.map(r => r.id), title: ticket.title, worker: a.worker, branch: session.branch, baseline: session.baseline, status: shown, ticket_status: ticket.status, outcome: ticket.outcome, accepted_at: ticket.accepted_at, branch_discarded_at: ticket.branch_discarded_at, steers: steers.get(id) ?? [], delegations: delegations.get(id) ?? [], wording,
        events: (tail.get(id) ?? []).map(e => events.get(e.id) ?? plain(e)) })];
    });
  }
  private activity(a: Assignment): WorkerActivity | undefined {
    if (a.status === 'running') return assignmentActivity(this.ledger, a);
    if (a.status !== 'queued' && a.status !== 'starting') return undefined;
    // 上一轮是断线收场的，排着的这一轮是接着重连。
    const stalled = this.q("SELECT e.at FROM worker_events e WHERE e.kind IN ('stalled','worker_error') AND e.assignment_id=(SELECT id FROM assignments WHERE ticket_id=? AND rowid<(SELECT rowid FROM assignments WHERE id=?) ORDER BY rowid DESC LIMIT 1)").get(a.ticket_id, a.id) as { at: string } | undefined;
    return stalled && { doing: 'reconnect', last_active_at: stalled.at };
  }
  /** 交给 bot 的票：没有工人和分支，状态从票换算。归档了的 bot 也照它现在的名字。 */
  private botView(ticket: Ticket, row: BotRow, plan?: PlanRef & { held: boolean }): Omit<TaskView, 'rev'> {
    const peer = (JSON.parse(ticket.mandate) as { peer?: { name: string; open?: true } }).peer;
    const bot: TaskBot = { id: row.id, name: row.name, conv: row.conv, ...(ticket.status === 'waiting_user' && peer?.open && { asking: peer.name }), ...(row.archived_at && { archived: true as const }) };
    const status: AssignmentStatus = ticket.status === 'open' ? 'queued' : ticket.status !== 'ended' ? 'running' : ticket.outcome === 'done' ? 'completed' : ticket.outcome === 'cancelled' ? 'stopped' : 'failed';
    const confirmed = ticket.status === 'waiting_user' ? `「${bot.name}」在问${bot.asking ?? '元'}` : status === 'completed' ? `「${bot.name}」交回来了` : status === 'failed' ? '没做成' : status === 'stopped' ? '已停' : null;
    // 结束后票不再被改，updated_at 就是结束那一刻。
    return { bot, ...(plan && { plan }), ...(ticket.status === 'waiting_user' && { waiting_on: 'question' as const }), ...(ticket.status === 'ended' && { ended_at: ticket.updated_at }), id: ticket.id, event_entry_count: 0, report_mode: ticket.report_mode, assignment_ids: [], title: ticket.title, worker: '', branch: null, baseline: null,
      status, ticket_status: ticket.status, outcome: ticket.outcome, accepted_at: ticket.accepted_at, branch_discarded_at: ticket.branch_discarded_at, steers: [], delegations: [],
      wording: { recorded: `交给「${bot.name}」了`, delivered: ticket.status === 'open' ? null : `「${bot.name}」处理中`, confirmed }, events: [] };
  }
  // claude-agent-acp 首个 tool_call 的 title 只是占位（Terminal、Read File）、status 永远是 pending；
  // 真命令和做完没做完都在后续 tool_call_update 里，不是每条都带，各取最新一条带的。返回换过 payload 的那几条。
  private withLatestUpdates(events: (WorkerEvent & { ticket: string })[]): Map<number, WorkerEvent> {
    const calls = events.flatMap(e => {
      if (e.kind !== 'tool_call') return [];
      const payload = JSON.parse(e.payload) as { toolCallId?: unknown };
      return typeof payload.toolCallId === 'string' ? [{ e, payload, call: payload.toolCallId }] : [];
    });
    // 更新都排在那次调用后面：每个工人只从要看的最早那次调用往后翻，不解析它前面的全部输出。
    const from: Record<string, number> = {};
    for (const { e } of calls) from[e.assignment_id] = Math.min(from[e.assignment_id] ?? e.id, e.id);
    const rows = this.q(`SELECT assignment_id,json_extract(payload,'$.toolCallId') AS call,CASE json_type(payload,'$.title') WHEN 'text' THEN json_extract(payload,'$.title') END AS title,
      CASE json_type(payload,'$.status') WHEN 'text' THEN json_extract(payload,'$.status') END AS status FROM worker_events
      WHERE id IN (SELECT e.id FROM json_each(?) f CROSS JOIN worker_events e ON e.assignment_id=f.key AND e.id>f.value) AND kind='tool_result' AND json_extract(payload,'$.toolCallId') IN ${IDS} ORDER BY id`)
      .all(JSON.stringify(from), JSON.stringify([...new Set(calls.map(c => c.call))])) as { assignment_id: string; call: string; title: string | null; status: string | null }[];
    const latest = new Map<string, ToolUpdate>();
    for (const r of rows) {
      const key = JSON.stringify([r.assignment_id, r.call]);
      latest.set(key, { ...latest.get(key), ...(r.title !== null && { title: r.title }), ...(r.status !== null && { status: r.status }) });
    }
    return new Map(calls.flatMap(({ e, payload, call }) => {
      const update = latest.get(JSON.stringify([e.assignment_id, call]));
      return update && Object.keys(update).length ? [[e.id, { ...plain(e), payload: JSON.stringify({ ...payload, ...update }) }] as const] : [];
    }));
  }
  // endedLimit 给定时，没结束的全给，结束的只给最近结束的 endedLimit 张。
  list(endedLimit?: number): TaskView[] {
    const rows = this.ledger.db.prepare('SELECT id,status,updated_at FROM tickets ORDER BY rowid DESC').all() as { id: string; status: string; updated_at: string }[];
    const recent = endedLimit === undefined ? null : new Set(rows.filter(r => r.status === 'ended').sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, endedLimit).map(r => r.id));
    return this.batch(rows.filter(r => !recent || r.status !== 'ended' || recent.has(r.id)).map(r => r.id));
  }
  /** 看板的一页。不带 before：没结束的、最近结束的 50 张，加上眼前还要用到的旧票（有待办卡、在列出的清单里、主人置顶）。
      带 before：比那张票结束得更早的。next_before 在还有更早的时给。 */
  page(options: { before?: string; limit?: number; plans?: readonly string[] } = {}): { tasks: TaskView[]; more: boolean; next_before?: string } {
    const { before, limit = 50, plans = [] } = options;
    const db = this.ledger.db;
    const ended = (before === undefined
      ? db.prepare("SELECT id FROM tickets WHERE status='ended' ORDER BY updated_at DESC,rowid DESC LIMIT ?").all(limit + 1)
      : db.prepare("SELECT id FROM tickets WHERE status='ended' AND (updated_at,rowid) < (SELECT updated_at,rowid FROM tickets WHERE id=?) ORDER BY updated_at DESC,rowid DESC LIMIT ?").all(before, limit + 1)) as { id: string }[];
    const more = ended.length > limit;
    const window = ended.slice(0, limit).map(r => r.id);
    let ids = window;
    if (before === undefined) {
      const keep = db.prepare(`SELECT id FROM tickets WHERE status<>'ended'
        UNION SELECT coalesce(a.ticket_id,d.ticket_id,i.ref_id) FROM inbox_items i LEFT JOIN approvals a ON a.id=i.ref_id LEFT JOIN delegations d ON d.id=i.ref_id WHERE i.status='open'
        UNION SELECT t.value FROM plan_steps s, json_each(json_insert(s.old_tickets,'$[#]',s.ticket_id,'$[#]',s.redo_of)) t WHERE s.plan_id IN ${IDS}
        UNION SELECT item_id FROM task_panel_items WHERE item_kind='task' AND pinned=1`).all(JSON.stringify(plans)) as { id: string | null }[];
      const wanted = new Set([...window, ...keep.map(r => r.id)]);
      ids = (db.prepare('SELECT id FROM tickets ORDER BY rowid DESC').all() as { id: string }[]).map(r => r.id).filter(id => wanted.has(id));
    }
    return { tasks: this.batch(ids), more, ...(more && { next_before: window.at(-1) as string }) };
  }
  private batch(ids: string[]): TaskView[] {
    // 原来每张票各扫一遍全部票的 mandate 和全部计划步，票一多就是平方；这里各扫一遍。
    // 计划步先到先得。
    const steps = this.ledger.db.prepare('SELECT s.plan_id AS id,s.key,s.ticket_id,s.redo_of,s.old_tickets,s.after,p.status FROM plan_steps s JOIN plans p ON p.id=s.plan_id ORDER BY s.rowid').all() as (PlanRef & { ticket_id: string | null; redo_of: string | null; old_tickets: string; after: string; status: string })[];
    const followed = new Set(steps.flatMap(s => (JSON.parse(s.after) as string[]).map(key => JSON.stringify([s.id, key]))));
    const plans = new Map<string, PlanRef & { held: boolean }>();
    for (const s of steps) for (const t of [s.ticket_id, s.redo_of, ...JSON.parse(s.old_tickets) as string[]])
      if (t !== null && !plans.has(t)) plans.set(t, { id: s.id, key: s.key, held: !(s.ticket_id === t && s.status === 'done' && !followed.has(JSON.stringify([s.id, s.key]))) });
    const next = successors(this.ledger);
    return this.views(ids, { used: usedByMany(this.ledger), next: t => next.get(t), plan: t => plans.get(t) });
  }
}
