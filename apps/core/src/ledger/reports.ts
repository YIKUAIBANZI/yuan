import type { Assignment, ArchiveEvent, DeliveryCheck, ReportCategory, ReportFact, ReportTask, Ticket, WorkerEvent } from '@yuan/shared';
import { actionLabel, parseReport, STATUS_SAYS, stuckSays, testsNotRunText } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import type { Config } from '../config.ts';
import type { Ledger } from './db.ts';
import { delegationCount, delegationPending, delegationResuming, openQuestion } from './delegations.ts';
import { newSteps, type NewSteps } from './worker-plan.ts';
import { brief, QUESTION_MAX } from '../workers/question.ts';
import { classifyDenied } from '../workers/permission-policy.ts';
import { isPaused, isPausing } from './pause.ts';
import { assignmentQuota } from './worker-quota.ts';
import { deniedActions } from './approval-actions.ts';
import { approvalHint } from './approval-executors.ts';
import { labelWorkerResult, normalizeTestsNotRunText, uncheckedLines } from './worker-results.ts';
import { deliveryFaults, doubtLines, type VerifyReport } from '../verify/index.ts';
import { PAUSED_SQL } from './assignments.ts';
import { SELF_REPO } from '../ops/self.ts';

export const REPORT_INTERVAL_MS = 15 * 60 * 1000;
// 5 分钟内，要开口的每张票上一次说到它时都已是同一句话、其间也没再开工（line 为 null），就不再单独发。
export const REPORT_DEDUP_MS = 5 * 60 * 1000;
export function duplicateReport(news: readonly { line: string | null; last?: { text: string; at: number } }[], now: number): boolean {
  // 末尾补一个句号：那句以问号收尾时原文没有句号。
  return news.every(({ line, last }) => line !== null && last !== undefined && now - last.at < REPORT_DEDUP_MS && ['：', '，'].some(a => ['，', '。'].some(b => `${last.text}。`.includes(a + line + b))));
}
const SAID_MAX = 300;
const compact = (s: string) => s.replace(/\s+/g, ' ').trim();
const clip = (s: string) => { const c = compact(s); return c.length > SAID_MAX ? `${c.slice(0, SAID_MAX - 1)}…` : c; };
// 一句结论，没验的，再加上要主人知道的；没写提醒就接着取正文。验了什么在任务详情里看。
export function workerSaid(message: string): string {
  const { lead, body, notes } = parseReport(message);
  const lines = body.split('\n');
  const rest = notes.length > 0 ? notes : lines.filter(l => !/^\s*(?:[-*+] \[[ xX]\]|\*\*(?:验证|没做)\*\*)/.test(l));
  // 没验的放在前面，截短时也留得住。
  return clip([lead, ...uncheckedLines(body).map(l => `没验：${l}`), ...rest].join(' '));
}
function saidLines(ledger: Ledger, tasks: readonly ReportTask[], news: readonly ReportFact[]): string {
  const lines: string[] = [];
  for (const id of new Set(news.map(f => f.ticket_id))) {
    const t = tasks.find(t => t.id === id);
    if (t?.status !== 'ended') continue;
    const row = ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string } | undefined;
    const claim = row && (JSON.parse(labelWorkerResult(row.body)) as { worker_claim?: { text?: string } }).worker_claim?.text;
    const said = claim && workerSaid(claim);
    if (said) lines.push(`「${t.title}」工人说（未核实）：${said}`);
  }
  return lines.length ? `\n\n${lines.join('\n')}` : '';
}
// 输入仅由 core 的账本适配器构造。payload/工人自然语言从不参与分类。
export function classifyReport(f: { source: string; kind?: string; status?: string; outcome?: string | null; declared_action?: string | null; affects_verification?: boolean }): ReportCategory | null {
  if (f.source === 'approval') return 'needs_approval';
  if (f.source === 'inbox') return 'blocked';
  if (f.source === 'ticket') {
    if (f.status === 'waiting_user') return 'blocked';
    if (f.status !== 'ended') return null;
    return f.outcome === 'done' ? 'done' : f.outcome === 'failed' ? 'failed' : 'milestone';
  }
  if (f.source !== 'event') return null;
  if (f.kind === 'permission_denied') return f.declared_action || f.affects_verification ? 'blocked' : null;
  if (f.kind === 'unknown' || f.kind === 'refs_drift') return 'blocked';
  if (f.kind === 'init_verified') return 'milestone';
  if (['tool_call','tool_result','message_chunk','thought','plan'].includes(f.kind ?? '')) return 'progress';
  return null;
}
/** 主人按的暂停：不是受阻，也不是停止。 */
type StatusTask = ReportTask & { paused?: boolean; pausing?: boolean; /** 补话打断了工人，补充却没转到，票交给了主人。 */ steer_lost?: boolean; /** 没仓库的票交的东西里 core 查出的毛病。 */ faults?: string; /** 工人正在问主人的那句，和它给的选法。 */ question?: string; options?: string[]; /** 这次要说的进展。 */ steps?: NewSteps };
const STEPS_SHOWN = 3;
function stepsText({ finished, next, done, total }: NewSteps): string {
  const more = finished.length > STEPS_SHOWN ? `等 ${finished.length} 步` : '';
  return `；刚做完${finished.slice(-STEPS_SHOWN).map(s => `「${s}」`).join('')}${more}${next ? `，接着「${next}」` : ''}（${done}/${total}）`;
}
export function statusText(t: StatusTask): string {
  const status = statusWithoutDecisions(t);
  return t.user_denied_actions?.length ? `${status}；${t.user_denied_actions.map(action => `${actionLabel(action)} 被你拒了`).join('、')}` : status;
}
function statusWithoutDecisions(t: StatusTask): string {
  if (t.paused) return STATUS_SAYS.paused;
  if (t.pausing) return STATUS_SAYS.pausing;
  if (t.status === 'waiting_user' && t.worker_quota) return t.worker_quota.message;
  if (t.status === 'waiting_user' && t.delegation_pending) return STATUS_SAYS.delegating;
  if (t.stopping) return STATUS_SAYS.stopping;
  if (t.status === 'waiting_user' && !t.steer_lost && t.blocked_actions?.length) return `卡在 ${t.blocked_actions.map(b => `${actionLabel(b.action)}（${b.attempted ? '工人已尝试，被拒' : '工人未尝试'}）`).join('、')}，等你处理`;
  if (t.approval) return `等你处理 ${t.approval.split('、').map(actionLabel).join('、')}（${t.approval_hint ?? '现在只能拒绝，批准还没开放'}）${t.steer_lost ? '；补充没转到' : ''}`;
  if (t.status === 'waiting_user' && t.question_open) return `${STATUS_SAYS.question}${t.question ? `；问的是：${brief(t.question, QUESTION_MAX)}` : ''}`;
  if (t.steer_lost) return STATUS_SAYS.steer_lost;
  if (t.status === 'waiting_user') return t.stuck?.length ? stuckSays(t.stuck) : STATUS_SAYS.blocked;
  if (t.status === 'ended') {
    // 没仓库的票只查打不打得开，没人核实内容，只能说交付了。
    if (t.outcome === 'done' && t.plain) return t.faults ? `${STATUS_SAYS.delivered}；${t.faults}` : STATUS_SAYS.delivered;
    if (t.outcome === 'done') return `${STATUS_SAYS.done}${t.test_edits?.length ? `；改了旧测试 ${t.test_edits.join('、')}` : ''}${t.tests_not_run ? `；${normalizeTestsNotRunText(t.tests_not_run)}` : ''}`;
    if (t.outcome === 'failed') return STATUS_SAYS.failed;
    if (t.outcome === 'cancelled') return STATUS_SAYS.cancelled;
    return STATUS_SAYS.ended;
  }
  if (t.unknown) return STATUS_SAYS.unknown;
  if (t.status === 'open') return STATUS_SAYS.open;
  return `${t.denied_actions?.length ? `的 ${t.denied_actions.map(actionLabel).join('、')} 被拒，工人还在执行` : STATUS_SAYS.running}${t.steps ? stepsText(t.steps) : ''}`;
}
function deniedAction(payload: string): ReturnType<typeof classifyDenied> {
  try { return classifyDenied((JSON.parse(payload) as { request: unknown }).request); }
  catch { return null; }
}
export function planReport(tasks: readonly StatusTask[], facts: readonly ReportFact[], lastProgressAt: number, now: number, context: readonly StatusTask[] = tasks, intervalMs = REPORT_INTERVAL_MS, wave = false): { ids: number[]; text: string; progress: boolean; news: ReportFact[] } | null {
  if (!facts.length) return null;
  const allEnded = tasks.length > 0 && tasks.every(t => t.status === 'ended');
  const eligible = facts.filter(f => {
    const t = tasks.find(t => t.id === f.ticket_id); if (!t) return false;
    // 专岗派的一波全结束才叫它看一次结果，先做完的不单独叫。
    if (wave && ['done','failed','milestone'].includes(f.category)) return allEnded;
    if (['blocked','needs_approval','failed'].includes(f.category)) return true;
    // 主人自己按的暂停，之前攒的开工和进展也不再单独开口。
    if (t.paused || t.pausing) return false;
    // 代答/等待补充送达期间，旧的开工或进展事实也不能单独打断聊天。
    if (t.status === 'waiting_user' && (t.delegation_pending || t.delegation_resuming)) return false;
    if (t.report_mode === 'all_done') return allEnded;
    if (f.category === 'progress') return t.report_mode === 'phase' && now - lastProgressAt >= intervalMs;
    return true;
  });
  // 开工不惊动主人：派活时已经说过，这里搭下一条值得说的一起收口，不写进正文。已结束票的 milestone 是停止/未核实的终态，照常开口。
  const news = eligible.filter(f => f.category !== 'milestone' || tasks.find(t => t.id === f.ticket_id)?.status === 'ended');
  if (!news.length) return null;
  // 同一线索的多票合报。包含结束的票时仍从已落账 outcome 取词。
  // 只说有新情况的票：没变化的不陪着列，没答的问题也不跟着别的票再说一遍。
  const fresh = new Set(news.map(f=>f.ticket_id));
  const visible = context.filter(t=>fresh.has(t.id));
  // 收尾是工人那句问话时，问号就是句尾。
  const text = `${visible.length} 个任务：${visible.map(reportLine).join('，')}。`.replace(/([？?！!])。$/u, '$1');
  return { ids: eligible.map(f => f.id), text, progress: eligible.some(f => f.category === 'progress'), news };
}
export function reportLine(t: StatusTask): string {
  return `${t.title} ${statusText(t)}${t.delegation_count ? `；元替你答了 ${t.delegation_count} 个问题，可在工人卡查看和推翻` : ''}${t.landable ? '；改动还在任务分支上，说「合进来」才会换上' : ''}`;
}
export function recordReport(ledger: Ledger, op: string, ticketId: string, category: ReportCategory | null, at = Date.now()): void {
  if (category) ledger.db.prepare('INSERT OR IGNORE INTO report_facts(op_id,ticket_id,category,at) VALUES(?,?,?,?)').run(op,ticketId,category,at);
}
export function recordWorkerReport(ledger: Ledger, event: WorkerEvent, ticket: Ticket): void {
  let declared_action: string | null = null;
  if (event.kind === 'permission_denied') {
    try {
      const action = classifyDenied((JSON.parse(event.payload) as { request: unknown }).request);
      const m = JSON.parse(ticket.mandate) as { declared_actions?: string[]; needs_approval?: string[] };
      if (action && [...m.declared_actions ?? [], ...m.needs_approval ?? []].includes(action)) declared_action = action;
    } catch { /* 无法证明影响目标的拒绝只保留事件。 */ }
  }
  recordReport(ledger,`event:${event.id}`,ticket.id,classifyReport({ source: 'event', kind: event.kind, declared_action }),Date.parse(event.at));
}
// 升级前 Router 已消费的 core 结果包也算已汇报；只认同一轮的账本终态，不读回复措辞。
export function seedLegacyReports(ledger: Ledger, events: readonly ArchiveEvent[]): void {
  const db = ledger.db;
  db.transaction(() => {
    for (const e of events) {
      if (e.type !== 'assistant_message') continue;
      for (const id of e.inbound_ids) {
        // 只认工人交回的那种来话，别的不用查账本：每次启动都过一遍全部流水。
        if (!id.startsWith('worker:') || !id.endsWith(':final')) continue;
        const inbound = db.prepare("SELECT ticket_id,body FROM inbound WHERE id=? AND source='worker'").get(id) as { ticket_id: string; body: string } | undefined;
        if (!inbound) continue;
        let facts: { assignment_id?: string; outcome?: string | null; report_managed?: boolean };
        try { facts = JSON.parse(inbound.body) as typeof facts; } catch { continue; }
        if (!facts || facts.report_managed || !facts.assignment_id || id !== `worker:${facts.assignment_id}:final`) continue;
        const t = db.prepare("SELECT * FROM tickets WHERE id=? AND status IN ('waiting_user','ended')").get(inbound.ticket_id) as Ticket | undefined;
        const a = db.prepare('SELECT id FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(inbound.ticket_id) as { id: string } | undefined;
        if (!t || a?.id !== facts.assignment_id || t.outcome !== facts.outcome) continue;
        const op = `ticket:${t.id}:${a.id}:${t.status}:${t.outcome}`;
        recordReport(ledger,op,t.id,classifyReport({ source: 'ticket', status: t.status, outcome: t.outcome }),Date.parse(t.updated_at));
        db.prepare('UPDATE report_facts SET reported_at=? WHERE op_id=? AND reported_at IS NULL').run(Date.parse(e.recorded_at),op);
      }
    }
  })();
}
export function stageReports(ledger: Ledger, now: number, report?: Pick<Config['report'], 'digest_every_min'>): void {
  const db = ledger.db;
  db.transaction(() => {
    // 旧版本/重启补账：稳定 op_id，不因轮询重复创建事实。交给 bot 的票由 bot 自己交回，不进汇报。
    // 每秒都跑、票只增不减：op_id 在 SQL 里照 JS 模板拼（没派工是 undefined、没结论是 null），已记过的票不再取出来。
    // 按票的先后记：同一秒几张票都待记时汇报里的先后跟着它走；不写 ORDER BY 就随 tickets_status 索引变成先 ended 后 waiting_user。
    const pending = db.prepare(`SELECT * FROM (SELECT t.rowid AS rid, t.*, 'ticket:'||t.id||':'||COALESCE((SELECT id FROM assignments WHERE ticket_id=t.id ORDER BY rowid DESC LIMIT 1),'undefined')||':'||t.status||':'||COALESCE(t.outcome,'null') AS op
      FROM tickets t WHERE t.status IN ('waiting_user','ended') AND t.bot_id IS NULL AND NOT ${PAUSED_SQL}) WHERE NOT EXISTS (SELECT 1 FROM report_facts WHERE op_id=op) ORDER BY rid`).all() as (Ticket & { op: string })[];
    // 主人刚批、刚拒或刚补了话，工人还没重新起来：这时停着不是卡住。转不过去时 steer 落 failed，照常报。
    const resuming = db.prepare("SELECT 1 FROM steers WHERE ticket_id=? AND status IN ('recorded','cancelling')");
    for (const t of pending) {
      if (t.status === 'waiting_user' && (delegationPending(ledger,t.id) || resuming.get(t.id))) continue;
      recordReport(ledger,t.op,t.id,classifyReport({ source: 'ticket', status: t.status, outcome: t.outcome }),Date.parse(t.updated_at));
    }
    for (const p of db.prepare("SELECT id,ticket_id FROM approvals WHERE status='pending' AND short_code IS NULL").all() as { id: string; ticket_id: string }[]) recordReport(ledger,`approval:${p.id}`,p.ticket_id,'needs_approval',now);
    // 静音/全跑完模式和已结束票的普通进展不再开口，也不留给之后的模式切换。
    db.prepare("UPDATE report_facts SET reported_at=? WHERE category='progress' AND reported_at IS NULL AND ticket_id IN (SELECT id FROM tickets WHERE report_mode!='phase' OR status='ended')").run(now);
    // 清单里的票做完、没做成都叫醒元去判，由元开口；取消、要批的、工人问的照常报。
    // 判过关之后主人又让改的，清单不会再叫元判，这一次照常报。
    db.prepare("UPDATE report_facts SET reported_at=? WHERE reported_at IS NULL AND (category IN ('done','failed') OR (category='milestone' AND op_id NOT LIKE '%:ended:cancelled')) AND ticket_id IN (SELECT ticket_id FROM plan_steps WHERE ticket_id IS NOT NULL UNION SELECT redo_of FROM plan_steps WHERE redo_of IS NOT NULL UNION SELECT o.value FROM plan_steps, json_each(plan_steps.old_tickets) o) AND NOT EXISTS (SELECT 1 FROM plan_steps s WHERE s.ticket_id=report_facts.ticket_id AND s.status='passed' AND report_facts.at>unixepoch(s.updated_at,'subsec')*1000)").run(now);
    // 初识的票交付了由初识自己落地、起「说给主人」那一轮，不走普通汇报；没做成、被停的照常报。
    db.prepare("UPDATE report_facts SET reported_at=? WHERE reported_at IS NULL AND (category IN ('done','progress') OR (category='milestone' AND op_id NOT LIKE '%:ended:cancelled')) AND ticket_id IN (SELECT ticket_id FROM intro_runs WHERE ticket_id IS NOT NULL)").run(now);
    const threads = db.prepare("SELECT DISTINCT t.origin_thread_id AS id, json_extract(t.mandate,'$.for_ticket') AS owner FROM report_facts f JOIN tickets t ON t.id=f.ticket_id WHERE f.reported_at IS NULL").all() as { id: string; owner: string | null }[];
    for (const thread of threads) {
      const rows = db.prepare("SELECT * FROM tickets WHERE origin_thread_id=? AND json_extract(mandate,'$.for_ticket') IS ? ORDER BY rowid").all(thread.id, thread.owner) as Ticket[];
      const unsaid = db.prepare("SELECT f.* FROM report_facts f JOIN tickets t ON t.id=f.ticket_id WHERE t.origin_thread_id=? AND json_extract(t.mandate,'$.for_ticket') IS ? AND f.reported_at IS NULL ORDER BY f.id").all(thread.id, thread.owner) as ReportFact[];
      const tasks: StatusTask[] = rows.map(t => {
        const a = db.prepare('SELECT id,status,cancel_kind FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(t.id) as Pick<Assignment, 'id' | 'status' | 'cancel_kind'> | undefined;
        const question = openQuestion(ledger, t.id);
        const asked = question === undefined ? undefined : choices(question);
        const approval = db.prepare("SELECT action,detail FROM approvals WHERE ticket_id=? AND status='pending' ORDER BY rowid LIMIT 1").get(t.id) as { action: string; detail: string } | undefined;
        const m = JSON.parse(t.mandate) as { repo?: string | null; declared_actions?: string[]; needs_approval?: string[]; tests_not_run?: string; tests_not_run_reason?: string };
        const denied = db.prepare("SELECT detail FROM approvals WHERE ticket_id=? AND status IN ('denied','pending') ORDER BY rowid").all(t.id) as { detail: string }[];
        const attempted = new Set(denied.map(row => deniedAction(row.detail)));
        const declared = [...m.declared_actions ?? [], ...m.needs_approval ?? []];
        const events = a ? db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='permission_denied' ORDER BY id").all(a.id) as { payload: string }[] : [];
        const denied_actions = [...new Set(events.map(row => deniedAction(row.payload)).filter((action): action is NonNullable<typeof action> => action !== null && declared.includes(action)))];
        let action: string | undefined;
        let approval_hint: string | undefined;
        if (approval) { try { const d = JSON.parse(approval.detail) as { action?: string; categories?: string[] }; action = d.action ?? d.categories?.join('、') ?? '权限请求'; approval_hint = ['steer_action', 'task_grant'].includes(approval.action) ? '可以批准或拒绝' : approvalHint(d.action ? [d.action] : []); } catch { action = '权限请求'; } }
        // 停住时说清卡在哪条核实、做完时带上元放行过的旧测试改动，都取最新一份工人回报。
        const worker = t.status === 'waiting_user' || t.outcome === 'done' ? db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(t.id) as { body: string } | undefined : undefined;
        const report = worker && JSON.parse(worker.body) as Partial<Pick<VerifyReport, 'checks' | 'tamper' | 'test_edits'>> & { delivery?: DeliveryCheck[] };
        const stuck = t.status === 'waiting_user' && report ? doubtLines(report) : [];
        const test_edits = t.outcome === 'done' && report?.test_edits?.fits ? report.test_edits.files : [];
        const faults = t.outcome === 'done' && report?.delivery ? deliveryFaults(report.delivery) : '';
        return { ...t, ...(m.repo === null && { plain: true }), ...(m.repo === SELF_REPO && t.outcome === 'done' && { landable: true }), user_denied_actions: deniedActions(ledger,t.id,true), ...(a && { worker_quota: assignmentQuota(ledger, a.id) }), delegation_pending: delegationPending(ledger,t.id), question_open: question !== undefined, ...(asked && { question: asked.text, options: asked.options }), delegation_resuming: delegationResuming(ledger,t.id), delegation_count: delegationCount(ledger,t.id), approval: action, ...(approval_hint && { approval_hint }), stopping: a?.status === 'stop_requested', paused: isPaused(t, a), pausing: isPausing(a), unknown: a?.status === 'unknown', steer_lost: t.status === 'waiting_user' && (a?.cancel_kind === 'steer' || a?.status === 'unknown'), blocked_actions: (m.needs_approval ?? []).filter(action => !deniedActions(ledger,t.id,true).includes(action)).map(action => ({ action, attempted: attempted.has(action as ReturnType<typeof classifyDenied>) })), denied_actions, tests_not_run: testsNotRunText(m), ...(stuck.length ? { stuck } : {}), ...(test_edits.length ? { test_edits } : {}), ...(faults && { faults }) };
      });
      // all_done 的全部结束以该 Thread 的全部票判断；文案包含本轮相关票与仍在跑的票。
      const clock = db.prepare('SELECT last_progress_at FROM report_clocks WHERE thread_id=?').get(thread.id) as { last_progress_at: number } | undefined;
      const intervalMs = report ? report.digest_every_min * 60_000 : REPORT_INTERVAL_MS;
      // 做完一步才算进展。没做完新的就当场收口：以后做完一步，那份新清单自己会再记一条。
      const still = new Set<string>(); const stepped = new Map<StatusTask, NewSteps>();
      for (const t of tasks) {
        if (!unsaid.some(f => f.category === 'progress' && f.ticket_id === t.id)) continue;
        const steps = t.status === 'running' && !t.paused && !t.pausing && !t.stopping && !t.unknown && !t.approval ? newSteps(ledger, t.id, clock?.last_progress_at ?? 0) : undefined;
        if (steps) { stepped.set(t, steps); continue; }
        still.add(t.id);
        db.prepare("UPDATE report_facts SET reported_at=? WHERE ticket_id=? AND category='progress' AND reported_at IS NULL").run(now, t.id);
      }
      // 从没说过进展的线索，间隔从这几张票头一次有动静算起，收口了的也算。
      const lastProgressAt = clock?.last_progress_at ?? (stepped.size ? db.prepare("SELECT MIN(at) FROM report_facts WHERE category='progress' AND ticket_id IN (SELECT value FROM json_each(?))").pluck().get(JSON.stringify([...stepped.keys()].map(t => t.id))) as number : now);
      // 间隔没到时别的事先开口，不带出这几步：时钟没前移，到点还要说。
      if (now - lastProgressAt >= intervalMs) for (const [t, steps] of stepped) t.steps = steps;
      const facts = unsaid.filter(f => f.category !== 'progress' || !still.has(f.ticket_id));
      const ids = new Set(facts.map(f => f.ticket_id));
      const relevant = tasks.filter(t => t.status !== 'ended' || ids.has(t.id));
      const plan = planReport(tasks,facts,lastProgressAt,now,relevant,intervalMs,thread.owner !== null);
      if (!plan) continue;
      const news = plan.news.map((f) => {
        // 去重只比汇报那句话，「工人说」段落不参与。
        const row = db.prepare('SELECT b.text,i.created_at FROM report_batches b JOIN inbound i ON i.id=b.inbound_id, json_each(b.fact_ids) x JOIN report_facts r ON r.id=x.value WHERE b.thread_id=? AND r.ticket_id=? ORDER BY b.rowid DESC LIMIT 1').get(thread.id, f.ticket_id) as { text: string; created_at: string } | undefined;
        const last = row && { text: row.text.split('\n\n')[0] ?? '', at: Date.parse(row.created_at) };
        // 上一次说完又开过工的，同一句话也是新消息（卡住→续跑→又卡住）。
        const restarted = last && db.prepare("SELECT 1 FROM report_facts WHERE category='milestone' AND ticket_id=? AND at>?").get(f.ticket_id, last.at);
        const t = tasks.find(t => t.id === f.ticket_id);
        return { line: t && !restarted ? reportLine(t) : null, ...(last && { last }) };
      });
      if (!thread.owner && duplicateReport(news, now)) {
        // 事实照样收口，不再开口；进展时钟照常前移，避免下一轮又拿同一批事实重算。
        for (const id of plan.ids) db.prepare('UPDATE report_facts SET reported_at=? WHERE id=? AND reported_at IS NULL').run(now,id);
        if (plan.progress) db.prepare('INSERT INTO report_clocks VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET last_progress_at=excluded.last_progress_at').run(thread.id,now);
        continue;
      }
      // 这次只有一张票在问，它的选法就挂在这条下面；两张都在问时一排钮分不清答的是谁。
      const asking = tasks.filter(t => t.question_open && plan.news.some(f => f.ticket_id === t.id));
      const options = asking.length === 1 ? asking[0]?.options ?? [] : [];
      const text = plan.text + saidLines(ledger, tasks, plan.news) + (options.length ? `\n\n${options.map(o => `[[${o}]]`).join(' ')}` : '');
      const op = `report:${thread.id}:${Math.max(...plan.ids)}`;
      db.prepare('INSERT OR IGNORE INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(op,op,thread.id,JSON.stringify(plan.ids),text);
      db.prepare('INSERT OR IGNORE INTO inbound(id,source,thread_id,body,created_at) VALUES(?,?,?,?,?)').run(op,'report',thread.id,text,new Date(now).toISOString());
      for (const id of plan.ids) db.prepare('UPDATE report_facts SET reported_at=? WHERE id=? AND reported_at IS NULL').run(now,id);
      if (plan.progress) db.prepare('INSERT INTO report_clocks VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET last_progress_at=excluded.last_progress_at').run(thread.id,now);
    }
  })();
}
