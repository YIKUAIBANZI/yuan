import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { prepareProduct, reviewDelivery, stopDelivery } from '../bots/delivery.ts';
import { botTicket, cancelTicket, enqueueBot } from '../bots/assign.ts';
import { asksOf, clean, goneFile, relayMandate, stepDirs, upstreamOf, upstreamText } from '../bots/relay.ts';
import { liveBots, named } from '../bots/store.ts';
import type { PlanStepStatus, PlanStepView, PlanView, Ticket } from '@yuan/shared';
import { PAUSED_SQL } from '../ledger/assignments.ts';
import type { Ledger } from '../ledger/db.ts';
import type { DispatchInput, Tickets } from '../ledger/tickets.ts';
import { planHeld } from '../ledger/tickets.ts';
import { requestSteer, sessionForgotten, SteerError } from '../ledger/steers.ts';
import { showAgain } from '../ledger/task-panel.ts';
import { endedLabel, resultDigest } from '../ledger/worker-results.ts';
import { markWork } from '../episodes/episodes.ts';
import { namedOn } from '../workers/status.ts';
import { projectDirs } from '../workers/task-dir.ts';
import { doneNote } from '../pulse/store.ts';
import { dataBlock } from './data.ts';
import type { RefArg } from '../ledger/refs.ts';
import type { MaybeSame } from './tools/same.ts';
import type { TurnOutcome } from './types.ts';
export { planHeld };

// 清单是元自己写的；这里只管机械的部分：到点开工、做完叫醒、判完接着走、看板和上下文要看的样子。
export type StepSpec = { key: string; title: string; expect: string;
  /** 交给哪个专岗做；checks 怎么算好，一条一句；avoid 不做什么。 */
  bot?: string; checks?: string[]; avoid?: string; product_bot?: string; review_bot?: string; worker?: string; model?: string; effort?: string; after?: string[];
  repo?: string; paths?: string[]; actions?: string[]; context?: string; skills?: string[]; refs?: RefArg[]; acceptance?: unknown };
// 校验一步、备好派工输入；目录、git 这类准备在这里做，账本事务之外。dryRun 是写清单时的预校验，不该留下任何东西。
export type Prepare = (step: StepSpec, extra: { inputs: string[]; continueFrom?: string; srcEventIds: string[]; threadId: string; plan?: { title: string; dir?: string }; upstream?: string; dryRun?: boolean }) =>
  { ok: true; input: DispatchInput } | { ok: false; code: string; text: string };
export type Rejection = { ok: false; code: string; text: string };
export type PlanDiff = { added: string[]; changed: string[]; removed: string[] };
export type PlanDeps = { prepare: Prepare; tickets: Tickets };
export type PlanTurn = { botId?: string; id: string; threadId: string; episodeId: string | null; srcEventIds: string[]; source: 'chat' | 'schedule' | 'plan' };

type PlanRow = { id: string; title: string; thread_id: string; episode_id: string | null; turn_id: string; src_event_ids: string; status: PlanView['status']; stop_reason: PlanView['stop_reason']; rev: number; created_at: string; updated_at: string; project_dir: string | null };
type StepRow = { id: string; plan_id: string; key: string; position: number; title: string; expect: string; spec: string; after: string; status: PlanStepStatus; ticket_id: string | null; redo_of: string | null; note: string | null; updated_at: string; old_tickets: string };
// 这一步换下来的票（重做另派、停下后重写再开工）记进 old_tickets，仍算清单里的票，不单独验收、不单独汇报。
const RETIRE = "old_tickets=CASE WHEN plan_steps.ticket_id IS NULL THEN plan_steps.old_tickets ELSE json_insert(plan_steps.old_tickets,'$[#]',plan_steps.ticket_id) END";

const SPEC_KEYS = ['bot', 'checks', 'avoid', 'product_bot','review_bot','worker', 'model', 'effort', 'repo', 'paths', 'actions', 'context', 'skills', 'refs', 'acceptance'] as const;
// 开过工的步骤改不得；停了、取消了的步骤在主人发话重写时回到等开工。
const LOCKED: PlanStepStatus[] = ['running', 'judging', 'passed'];
export const STEP_WORD: Record<PlanStepStatus, string> = { pending: '等开工', running: '在做', judging: '等元判', passed: '过了', stopped: '停了', dropped: '取消了' };
const no = (code: string, text: string): Rejection => ({ ok: false, code, text });
const specJson = (s: StepSpec) => JSON.stringify(Object.fromEntries(SPEC_KEYS.flatMap((k) => s[k] === undefined ? [] : [[k, s[k]]])));
const afterOf = (s: StepRow) => JSON.parse(s.after) as string[];
const specOf = (s: StepRow): StepSpec => ({ ...JSON.parse(s.spec) as Omit<StepSpec, 'key' | 'title' | 'expect' | 'after'>, key: s.key, title: s.title, expect: s.expect, after: afterOf(s) });
const planRow = (ledger: Ledger, id: string) => ledger.db.prepare('SELECT * FROM plans WHERE id=?').get(id) as PlanRow | undefined;
const stepRows = (ledger: Ledger, planId: string) => ledger.db.prepare('SELECT * FROM plan_steps WHERE plan_id=? ORDER BY position').all(planId) as StepRow[];
const ticketOf = (ledger: Ledger, id: string) => ledger.db.prepare('SELECT * FROM tickets WHERE id=?').get(id) as Ticket;
// 重做还给上次那个工人；它可能是换上来的，型号也用上次那张票上的，不照这一步原来写的。
function sameWorker(ledger: Ledger, ticket: Ticket): Pick<StepSpec, 'worker' | 'model' | 'effort'> {
  const worker = workerOf(ledger, ticket.id); if (worker === undefined) return {};
  return { model: undefined, effort: undefined, ...namedOn(ledger, ticket, worker), worker };
}
const workerOf = (ledger: Ledger, ticketId: string) => (ledger.db.prepare('SELECT worker FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(ticketId) as { worker: string } | undefined)?.worker;
/** 一件事最多几个专岗接力：再多，交接比做事还费。 */
const MAX_BOTS = 3;
const terminalKey = (steps: readonly { key: string; after: string[] }[]) => steps.find((s) => !steps.some((o) => o.after.includes(s.key)))?.key;

/** 步骤的形状：key 唯一、等的步骤都在、无环、恰好一个终点（无环时别的步骤自然都走得到它）。 */
function shape(steps: readonly StepSpec[]): Rejection | null {
  if (!steps.length) return no('no_steps', '清单至少要有一步');
  const keys = steps.map((s) => s.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup !== undefined) return no('duplicate_key', `步骤 key 重复：${dup}`);
  for (const s of steps) for (const a of s.after ?? []) if (!keys.includes(a) || a === s.key) return no('after_unknown', `步骤 ${s.key} 等的 ${a} 不在清单里`);
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (key: string): boolean => {
    if (state.get(key) === 'done') return false;
    if (state.get(key) === 'visiting') return true;
    state.set(key, 'visiting');
    const cyclic = (steps.find((s) => s.key === key)?.after ?? []).some(visit);
    state.set(key, 'done');
    return cyclic;
  };
  if (keys.some(visit)) return no('cycle', '步骤之间互相等，成了环');
  const ends = steps.filter((s) => !steps.some((o) => o.after?.includes(s.key)));
  if (ends.length !== 1) return no('terminals', `清单要恰好一个终点（没有别的步骤等它），现在有 ${ends.length} 个：${ends.map((s) => s.key).join('、')}`);
  return null;
}

/** 交给专岗的步骤：岗在、写了怎么算好、不和工人的写法混着填。 */
function botSteps(ledger: Ledger, turn: PlanTurn, steps: readonly StepSpec[]): Rejection | null {
  const mine = steps.filter((s) => s.bot !== undefined);
  if (!mine.length) return null;
  if (turn.botId) return no('bot_scope', '专岗不能再派别的专岗；要别的岗接手，说给主人或元');
  const names = liveBots(ledger.db).map((b) => b.name);
  for (const s of mine) {
    if (!names.includes(s.bot as string)) return no('bot_missing', `步骤 ${s.key}：没有叫「${s.bot}」的专岗。在岗的：${names.join('、') || '没有'}`);
    if (!s.checks?.length) return no('checks_required', `步骤 ${s.key} 要写 checks：怎么算好，一条一句，做的人照着逐条填`);
    if (s.refs) return no('bot_or_worker', `步骤 ${s.key} 交给了专岗，不能填 refs；要借旧任务的内容，把摘录写进 context`);
    const mixed = (['worker', 'model', 'effort', 'repo', 'paths', 'actions', 'skills', 'acceptance', 'product_bot', 'review_bot'] as const).find((k) => s[k] !== undefined);
    if (mixed) return no('bot_or_worker', `步骤 ${s.key} 交给了专岗，不能再填 ${mixed}；要改代码的步骤派给工人`);
  }
  if (new Set(mine.map((s) => s.bot)).size > MAX_BOTS) return no('too_many_bots', `一件事最多 ${MAX_BOTS} 个专岗接力，并一并步骤`);
  return null;
}

export function planView(ledger: Ledger, id: string): PlanView {
  const p = planRow(ledger, id); if (!p) throw new Error(`清单不存在：${id}`);
  const steps: PlanStepView[] = stepRows(ledger, id).map((s) => {
    const spec=specOf(s);
    const phase=s.status==='pending'?'梳理需求':s.status==='running' && s.ticket_id && ticketOf(ledger,s.ticket_id).status==='ended'?'复核证据':STEP_WORD[s.status];
    const ticket = s.ticket_id ? ticketOf(ledger, s.ticket_id) : undefined;
    const t = spec.bot && s.ticket_id ? botTicket(ledger, s.ticket_id) : undefined;
    const m = t && relayMandate(t);
    const live = spec.bot && !t ? liveBots(ledger.db).find((b) => b.name === spec.bot) : undefined;
    const asks = t && asksOf(ledger, t.id);
    return { ...(spec.bot && { bot: t ? { name: t.bot.name, id: t.bot.id, conv: t.bot.conv } : { name: spec.bot, ...(live && { id: live.id, conv: live.conv }) }, checks: spec.checks }),
      ...(m?.hand && { hand: m.hand }), ...(asks?.length && { asks }), ...(ticket && { started_at: ticket.created_at, ...(ticket.status === 'ended' && { ended_at: ticket.updated_at }) }),
      ...(spec.product_bot && spec.review_bot && {collaboration:{product:spec.product_bot,review:spec.review_bot,phase}}),key: s.key, title: s.title, expect: s.expect, worker: (s.ticket_id && workerOf(ledger, s.ticket_id)) ?? spec.worker ?? null, model: spec.model ?? null, effort: spec.effort ?? null,
      after: afterOf(s), status: s.status, ticket_id: s.ticket_id, redo_of: s.redo_of, note: s.note };
  });
  const revisions = (ledger.db.prepare('SELECT rev,reason,at,diff FROM plan_revisions WHERE plan_id=? ORDER BY rev').all(id) as { rev: number; reason: string | null; at: string; diff: string }[]).map((r) => ({ ...r, diff: JSON.parse(r.diff) as unknown }));
  const last = ledger.db.prepare('SELECT turn_id FROM plan_revisions WHERE plan_id=? ORDER BY rev DESC LIMIT 1').get(id) as { turn_id: string } | undefined;
  return { id: p.id, turn_id: last?.turn_id ?? p.turn_id, title: p.title, status: p.status, stop_reason: p.stop_reason, rev: p.rev, steps, revisions };
}

/** 整张重写；不带 planId 是新建。写完把等得到的步骤派出去。 */
type PlanInput = { planId?: string; title: string; project?: string; reason?: string; steps: StepSpec[] };
type Written = { ok: true; plan: PlanView; diff: PlanDiff } | Rejection;
export function writePlan(ledger: Ledger, op: string, turn: PlanTurn, input: PlanInput, deps: PlanDeps): Written;
export function writePlan(ledger: Ledger, op: string, turn: PlanTurn, input: PlanInput, deps: PlanDeps, same: ((repos: (string | null)[]) => MaybeSame | undefined) | undefined): Written | MaybeSame;
export function writePlan(ledger: Ledger, op: string, turn: PlanTurn, input: PlanInput, deps: PlanDeps,
  /** 都校验过、还没落单时问一句像不像旧任务；repos 是这份清单碰的仓库，null 是不带仓库的步骤。 */
  same?: (repos: (string | null)[]) => MaybeSame | undefined): Written | MaybeSame {
  const db = ledger.db;
  const prior = db.prepare('SELECT plan_id,diff FROM plan_revisions WHERE op_id=?').get(op) as { plan_id: string; diff: string } | undefined;
  if (prior) return { ok: true, plan: planView(ledger, prior.plan_id), diff: JSON.parse(prior.diff) as PlanDiff };
  // 写成 ops 指的就是 Ops：落进清单前换成它现在的名字，后面都按一字不差比。
  const bots = liveBots(db);
  const as = (name: string) => named(bots, name)?.name ?? name;
  input = { ...input, steps: input.steps.map((s) => ({ ...s, ...(s.bot !== undefined && { bot: as(s.bot) }), ...(s.product_bot !== undefined && { product_bot: as(s.product_bot) }), ...(s.review_bot !== undefined && { review_bot: as(s.review_bot) }) })) };
  const bad = shape(input.steps) ?? botSteps(ledger, turn, input.steps); if (bad) return bad;
  if (turn.source === 'plan' && !input.reason?.trim()) return no('reason_required', '只有汇报的这一轮改清单要写 reason：为什么改');
  if (input.project !== undefined && input.steps.every((s) => s.repo !== undefined)) return no('project_repo', 'project 只用于有不带仓库步骤的清单');
  const old = input.planId === undefined ? undefined : planRow(ledger, input.planId);
  if (input.planId !== undefined && !old) return no('plan_unknown', `没有这份清单：${input.planId}`);
  if (old?.status === 'done') return no('plan_done', `「${old.title}」已经做完了；要接着做就另写一份清单`);
  if (old?.status === 'stopped' && turn.source !== 'chat') return no('plan_stopped', `「${old.title}」停着，等主人发话再改`);
  const before = old ? stepRows(ledger, old.id) : [];
  const pair = input.steps.find(s => s.product_bot || s.review_bot);
  const previous = before.find(s => specOf(s).product_bot);
  if (pair || previous) {
    if (!pair || turn.source !== 'chat' || turn.botId || !turn.srcEventIds.length || input.steps.length !== 1 || !pair.repo || !pair.product_bot || !pair.review_bot || pair.product_bot === pair.review_bot)
      return no('team_scope', '仅允许元在用户提出需求时给一个仓库步骤指定不同的产品岗和验收岗');
    const names = liveBots(db).map(b => b.name);
    if (!names.includes(pair.product_bot) || !names.includes(pair.review_bot)) return no('team_missing', '需要两个在岗专岗');
    if (old && (!previous || old.thread_id !== turn.threadId || !input.reason?.trim() || previous.key !== pair.key ||
      ['repo','product_bot','review_bot'].some(k => JSON.parse(previous.spec)[k] !== Object.entries(pair).find(([key])=>key===k)?.[1])))
      return no('team_revision','修订必须在原对话写明原因并保留仓库、步骤和两岗');
  }
  // 主人改了要求：专岗做的步骤改到哪步重做哪步，等它的跟着重做，别的原样留着。工人开过工的步骤仍改不得。
  const redo = new Set<string>();
  const started = (key: string) => before.find((s) => s.key === key && LOCKED.includes(s.status));
  const fixed = (s: StepRow) => no('step_started', `步骤 ${s.key}「${s.title}」已经开工了，要原样留在清单里（标题、要的结果、做法、等谁都不能改）`);
  for (const s of before.filter((s) => !previous && LOCKED.includes(s.status))) {
    const now = input.steps.find((n) => n.key === s.key);
    if (now && now.title === s.title && now.expect === s.expect && specJson(now) === s.spec && JSON.stringify([...now.after ?? []].sort()) === JSON.stringify([...afterOf(s)].sort())) continue;
    if (turn.source !== 'chat' || specOf(s).bot === undefined) return fixed(s);
    redo.add(s.key);
  }
  for (let grew = redo.size > 0; grew;) {
    grew = false;
    for (const n of input.steps) if (!redo.has(n.key) && n.after?.some((a) => redo.has(a))) {
      const s = started(n.key);
      if (s && specOf(s).bot === undefined) return fixed(s);
      redo.add(n.key); grew = true;
    }
  }
  const kept = (key: string) => !previous && !redo.has(key) && started(key) !== undefined;
  const repos: (string | null)[] = [];
  for (const step of input.steps) {
    if (kept(step.key)) continue;
    if (step.bot !== undefined) { repos.push(null); continue; }
    const r = deps.prepare(step, { inputs: [], srcEventIds: turn.srcEventIds, threadId: old?.thread_id ?? turn.threadId, dryRun: true });
    if (!r.ok) return no(r.code, `步骤 ${step.key}「${step.title}」：${r.text}`);
    repos.push(r.input.repo ?? null);
  }
  const again = same?.(repos); if (again) return again;
  const diff: PlanDiff = {
    added: input.steps.filter((n) => !before.some((s) => s.key === n.key)).map((n) => n.key),
    changed: input.steps.filter((n) => before.some((s) => s.key === n.key && (n.title !== s.title || n.expect !== s.expect || specJson(n) !== s.spec || JSON.stringify(n.after ?? []) !== s.after || (redo.has(n.key) && started(n.key))))).map((n) => n.key),
    removed: before.filter((s) => !input.steps.some((n) => n.key === s.key)).map((s) => s.key),
  };
  const at = new Date().toISOString();
  const projectDir = input.project === undefined || old?.project_dir ? null
    : projectDirs(join(realpathSync(ledger.dataDir), 'workspace', 'tasks'), { title: input.title, project: input.project, cell: '', busy: () => false }).projectDir;
  const id = db.transaction(() => {
    const id = old?.id ?? `plan-${turn.id}-${(db.prepare('SELECT COUNT(*) AS n FROM plans WHERE turn_id=?').get(turn.id) as { n: number }).n + 1}`;
    const rev = (old?.rev ?? 0) + 1;
    if (!old) db.prepare("INSERT INTO plans (id,title,thread_id,episode_id,turn_id,src_event_ids,status,stop_reason,rev,created_at,updated_at) VALUES (?,?,?,?,?,?,'active',NULL,?,?,?)")
      .run(id, input.title, turn.threadId, turn.episodeId, turn.id, JSON.stringify([...new Set(turn.srcEventIds)]), rev, at, at);
    else {
      if (previous) {
        stopDelivery(ledger,old);
        if (previous.ticket_id && ticketOf(ledger,previous.ticket_id).status !== 'ended') deps.tickets.cancel('revise:'+op,previous.ticket_id);
      }
      // 主人发话后的重写把他这次的话也带给之后开工的步骤。
      const src = turn.source === 'chat' ? [...new Set([...JSON.parse(old.src_event_ids) as string[], ...turn.srcEventIds])] : JSON.parse(old.src_event_ids) as string[];
      db.prepare("UPDATE plans SET title=?,rev=?,src_event_ids=?,status='active',stop_reason=NULL,updated_at=? WHERE id=?").run(input.title, rev, JSON.stringify(src), at, id);
      if (old.status === 'stopped') {
        db.prepare("UPDATE inbox_items SET status='resolved' WHERE id LIKE ? AND status='open'").run(`plan:${id}:stopped:%`);
        showAgain(ledger, { kind: 'plan', id });
      }
    }
    if (projectDir) db.prepare('UPDATE plans SET project_dir=? WHERE id=?').run(projectDir, id);
    for (const s of before) if (redo.has(s.key) && s.ticket_id) cancelTicket(ledger, s.ticket_id);
    const gone = before.filter((s) => !input.steps.some((n) => n.key === s.key));
    for (const s of gone) db.prepare('DELETE FROM plan_steps WHERE id=?').run(s.id);
    input.steps.forEach((n, position) => {
      if (kept(n.key)) db.prepare('UPDATE plan_steps SET position=? WHERE id=?').run(position, `${id}:${n.key}`);
      // 停下、取消后被主人重写的步骤从头来：重做次数重新算。
      else db.prepare(`INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,ticket_id,redo_of,note,updated_at) VALUES (?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL,?)
        ON CONFLICT(id) DO UPDATE SET position=excluded.position,title=excluded.title,expect=excluded.expect,spec=excluded.spec,after=excluded.after,status='pending',${RETIRE},ticket_id=NULL,redo_of=NULL,note=NULL,updated_at=excluded.updated_at`)
        .run(`${id}:${n.key}`, id, n.key, position, n.title, n.expect, specJson(n), JSON.stringify(n.after ?? []), at);
    });
    // 删掉的步骤派过的票仍是清单里的票，挂到终点那步名下，不然会单独冒出来等验收。
    const orphans = [...new Set(gone.flatMap((s) => [...JSON.parse(s.old_tickets) as string[], ...(s.ticket_id ? [s.ticket_id] : [])]))];
    const end = stepRows(ledger, id).find((s) => s.key === terminalKey(input.steps.map((n) => ({ key: n.key, after: n.after ?? [] })))) as StepRow;
    if (orphans.length) db.prepare('UPDATE plan_steps SET old_tickets=? WHERE id=?').run(JSON.stringify([...orphans, ...JSON.parse(end.old_tickets) as string[]]), end.id);
    db.prepare('INSERT INTO plan_revisions (op_id,plan_id,rev,turn_id,reason,diff,at) VALUES (?,?,?,?,?,?,?)').run(op, id, rev, turn.id, input.reason ?? null, JSON.stringify(diff), at);
    return id;
  })();
  settle(ledger, id, deps);
  return { ok: true, plan: planView(ledger, id), diff };
}

/** 等的步骤都过了的步骤派出去；返回新派出的票号。 */
export function startReady(ledger: Ledger, planId: string, deps: PlanDeps): string[] {
  const started: string[] = [];
  for (const s of stepRows(ledger, planId)) {
    if (planRow(ledger, planId)?.status !== 'active') break;
    const all = stepRows(ledger, planId);
    if (s.status !== 'pending' || !afterOf(s).every((k) => all.find((o) => o.key === k)?.status === 'passed')) continue;
    const spec=specOf(s);
    let criteria: string | undefined;
    if (spec.product_bot) {
      if (ledger.db.prepare("SELECT 1 FROM tickets WHERE id IN (SELECT value FROM json_each(?)) AND status<>'ended'").get(s.old_tickets)) continue;
      const plan=planRow(ledger,planId) as PlanRow;
      const product=prepareProduct(ledger,plan,spec);
      if(product.state==='wait') continue;
      if(product.state!=='pass') { halt(ledger,plan,s,product.note,null); continue; }
      criteria=product.note;
      spec.context=[spec.context, dataBlock('product_criteria',criteria)].filter(Boolean).join('\n');
    }
    const id = launch(ledger, s, spec, deps, undefined, criteria);
    if (id) started.push(id);
  }
  return started;
}

// 派一张票给这一步：开工和没做成的重做都走这里。同仓库只有一步可接时自动接着它的分支做。
function launch(ledger: Ledger, step: StepRow, spec: StepSpec, deps: PlanDeps, redoOf?: string, criteria?: string): string | undefined {
  const db = ledger.db; const plan = planRow(ledger, step.plan_id); if (!plan) throw new Error(`清单不存在：${step.plan_id}`);
  const before = stepRows(ledger, plan.id).filter((o) => afterOf(step).includes(o.key));
  if (spec.bot !== undefined) return launchBot(ledger, plan, step, { ...spec, bot: spec.bot }, before, redoOf);
  const sameRepo = spec.repo === undefined ? [] : before.filter((o) => (JSON.parse(o.spec) as { repo?: string }).repo === spec.repo);
  const continueFrom = sameRepo.length === 1 ? sameRepo[0]?.ticket_id ?? undefined : undefined;
  const upstream = before.flatMap((o) => { const t = o.ticket_id ? ticketOf(ledger, o.ticket_id) : undefined; const u = t && upstreamOf(ledger, o, t); return u ? [{ ...u, ticket: t, expect: o.expect }] : []; });
  // 专岗交来的文件照前几单的产物给，没交文件的不算产物；工人交的由派工那边自己查。
  const hands = upstream.filter((u) => u.ticket.bot_id);
  const missing = goneFile(hands);
  if (missing) { halt(ledger, plan, step, `上一步交的文件不见了：${missing}`, null); return undefined; }
  const r = deps.prepare(spec, { plan: { title: plan.title, ...(plan.project_dir && { dir: plan.project_dir }) }, inputs: before.flatMap((o) => o.ticket_id && !hands.some((h) => h.ticket.id === o.ticket_id && !h.hand.outputs.length) ? [o.ticket_id] : []), ...(upstream.length && { upstream: upstreamText(upstream) }), ...(continueFrom && { continueFrom }), srcEventIds: JSON.parse(plan.src_event_ids) as string[], threadId: plan.thread_id });
  if (!r.ok) { halt(ledger, plan, step, `派不出去：${r.text}`, null); return undefined; }
  return db.transaction(() => {
    const prefix = `plan:${step.id}:`;
    const n = (db.prepare("SELECT COUNT(*) AS n FROM effects WHERE kind='start_assignment' AND substr(op_id,1,?)=?").get(prefix.length, prefix) as { n: number }).n;
    const ticket = deps.tickets.dispatch(`${prefix}${n + 1}`, r.input);
    db.prepare('UPDATE tickets SET episode_id=? WHERE id=?').run(plan.episode_id, ticket.id);
    if(criteria) db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.deliveryCriteria',?) WHERE id=?").run(criteria,ticket.id);
    markWork(ledger, plan.episode_id);
    const at = new Date().toISOString();
    db.prepare(`UPDATE plan_steps SET status='running',${RETIRE},ticket_id=?,redo_of=?,updated_at=? WHERE id=?`).run(ticket.id, redoOf ?? step.redo_of, at, step.id);
    db.prepare('UPDATE plans SET project_dir=COALESCE(project_dir,?),updated_at=? WHERE id=?').run(r.input.projectDir ?? null, at, plan.id);
    return ticket.id;
  })();
}

// 派给专岗：带上直接上游的交接单。重做、改了要求再做的，把它自己上一版也带上，在那上面改。
function launchBot(ledger: Ledger, plan: PlanRow, step: StepRow, spec: StepSpec & { bot: string }, before: StepRow[], redoOf?: string): string | undefined {
  const db = ledger.db;
  const bot = liveBots(db).find((b) => b.name === spec.bot);
  if (!bot) { halt(ledger, plan, step, `专岗「${spec.bot}」不在了`, null); return undefined; }
  const upstream = before.flatMap((o) => (o.ticket_id && upstreamOf(ledger, o, ticketOf(ledger, o.ticket_id))) || []);
  const missing = goneFile(upstream);
  if (missing) { halt(ledger, plan, step, `上一步交的文件不见了：${missing}`, null); return undefined; }
  // 旧票名单里可能挂着被删掉的步骤的票，只认这一步自己的。
  const last = redoOf ?? (JSON.parse(step.old_tickets) as string[]).findLast((t) => relayMandate(ticketOf(ledger, t)).relay?.key === step.key);
  const prior = last === undefined ? undefined : ticketOf(ledger, last);
  const mine = prior && relayMandate(prior).hand;
  const context = [spec.context, mine && `你上一版交的，在它上面改，不从头来：\n${dataBlock('previous', JSON.stringify(mine))}`].filter(Boolean).join('\n');
  const dirs = stepDirs(ledger, plan, bot.name, prior);
  return db.transaction(() => {
    const prefix = `plan:${step.id}:`;
    const n = (db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE bot_id IS NOT NULL AND substr(json_extract(mandate,'$.op'),1,?)=?").get(prefix.length, prefix) as { n: number }).n;
    const id = enqueueBot(ledger, { bot, thread: plan.thread_id, turn: plan.turn_id, src: JSON.parse(plan.src_event_ids) as string[], via: ledger.lastVia(), op: `${prefix}${n + 1}`,
      title: step.title, goal: step.title, deliverable: step.expect, acceptance: spec.checks ?? [], ...(context && { context }), avoid: spec.avoid, relay: { plan: plan.id, key: step.key }, dirs, upstream });
    const at = new Date().toISOString();
    db.prepare(`UPDATE plan_steps SET status='running',${RETIRE},ticket_id=?,redo_of=?,updated_at=? WHERE id=?`).run(id, redoOf ?? step.redo_of, at, step.id);
    db.prepare('UPDATE plans SET project_dir=?,updated_at=? WHERE id=?').run(dirs.project_dir, at, plan.id);
    return id;
  })();
}

const stopCard = (plan: PlanRow, key: string) => `plan:${plan.id}:stopped:${plan.rev}:${key}`;
// 这一步停下交给主人：清单停住，出一张卡，卡上是元说的原因。同一步接着做又停下，把原来那张重新打开。
function halt(ledger: Ledger, plan: PlanRow, step: StepRow, note: string, ticketId: string | null): void {
  const db = ledger.db; const at = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE plan_steps SET status='stopped',note=?,updated_at=? WHERE id=?").run(note, at, step.id);
    db.prepare("UPDATE plans SET status='stopped',stop_reason='stopped',updated_at=? WHERE id=?").run(at, plan.id);
    db.prepare("INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,'alert',?,?,'open',?) ON CONFLICT(id) DO UPDATE SET ref_id=excluded.ref_id,body=excluded.body,status='open',created_at=excluded.created_at")
      .run(stopCard(plan, step.key), ticketId, JSON.stringify({ type: 'plan_stopped', plan_id: plan.id, key: step.key, title: step.title, note }), at);
  })();
}

// 补开工，全部过了就收尾。
function settle(ledger: Ledger, planId: string, deps: PlanDeps): { started: string[]; done: boolean } {
  const started = startReady(ledger, planId, deps);
  const done = planRow(ledger, planId)?.status === 'active' && stepRows(ledger, planId).every((s) => s.status === 'passed');
  if (done) ledger.db.prepare("UPDATE plans SET status='done',updated_at=? WHERE id=?").run(new Date().toISOString(), planId);
  return { started, done };
}

/** 元判一步：过了接着走，重做每步只许一次，停下交给主人。 */
export function judgeStep(ledger: Ledger, op: string, input: { planId: string; key: string; verdict: 'pass' | 'redo' | 'stop'; note?: string }, deps: PlanDeps): { ok: true; plan: PlanView; next: string } | Rejection {
  const db = ledger.db;
  const plan = planRow(ledger, input.planId); if (!plan) return no('plan_unknown', `没有这份清单：${input.planId}`);
  const step = stepRows(ledger, plan.id).find((s) => s.key === input.key); if (!step) return no('step_unknown', `清单里没有这一步：${input.key}`);
  if (step.status !== 'judging' || !step.ticket_id) return no('not_judging', `步骤 ${step.key} 现在是「${STEP_WORD[step.status]}」，只有做完等判的步骤能判`);
  const note = input.note?.trim();
  if (input.verdict !== 'pass' && !note) return no('note_required', '重做和停下要写 note：重做写要工人改什么，停下写交给主人的那句话');
  const ticket = ticketOf(ledger, step.ticket_id);
  if (input.verdict === 'pass' && ticket.outcome === 'failed') return no('failed_cannot_pass', `「${ticket.title}」没做成，不能判过；重做或停下`);
  if (input.verdict === 'redo' && step.redo_of !== null) return no('redo_used', `步骤 ${step.key} 已经重做过一次；还不行就停下交给主人`);
  if (input.verdict === 'redo' && plan.status !== 'active') return no('plan_stopped', `「${plan.title}」停着，等主人发话再重做`);
  const at = new Date().toISOString();
  if (specOf(step).product_bot && input.verdict !== 'stop') {
    const gate=reviewDelivery(ledger,plan,specOf(step),ticket);
    if(gate.state!=='pass' || input.verdict!=='pass') return no('review_changed','复核未通过、版本已变化或要求额外返工。请停止原步并明确新需求。');
    input.note=gate.note;
  }
  if (input.verdict === 'stop') {
    halt(ledger, plan, step, note ?? '', ticket.id);
    return { ok: true, plan: planView(ledger, plan.id), next: '清单停下了，卡已经给主人；等他发话再接着做。' };
  }
  if (input.verdict === 'redo') {
    // 做完的票续同一个会话同一个分支；没做成、分支没了或会话被忘掉的给同一个工人另派一张。
    if (specOf(step).bot === undefined && ticket.outcome === 'done' && ticket.branch_discarded_at === null && !sessionForgotten(ledger, ticket.id)) {
      try { db.transaction(() => {
        requestSteer(ledger, { ticketId: ticket.id, text: note ?? '', source: 'router', op: `${op}:redo`, reopen: true });
        db.prepare("UPDATE plan_steps SET status='running',redo_of=ticket_id,note=?,updated_at=? WHERE id=?").run(note, at, step.id);
      })(); }
      catch (error) { if (error instanceof SteerError) return no('redo_refused', error.message); throw error; }
      return { ok: true, plan: planView(ledger, plan.id), next: `已让工人在「${ticket.title}」里接着改，做完再叫你。` };
    }
    db.prepare('UPDATE plan_steps SET note=?,updated_at=? WHERE id=?').run(note, at, step.id);
    const spec = specOf(step);
    const id = launch(ledger, step, spec.bot !== undefined ? { ...spec, context: [spec.context, `元看过上一版，要你改的：${note}`].filter(Boolean).join('\n') }
      : { ...spec, ...sameWorker(ledger, ticket), expect: `${spec.expect}\n\n${note}` }, deps, ticket.id);
    return { ok: true, plan: planView(ledger, plan.id), next: id ? `已另派一张票 ${id} 重做这一步，做完再叫你。` : '重做派不出去，清单停下了，卡已经给主人。' };
  }
  db.prepare("UPDATE plan_steps SET status='passed',note=?,updated_at=? WHERE id=?").run(specOf(step).product_bot ? input.note : note ?? null, at, step.id);
  const { started, done } = settle(ledger, plan.id, deps);
  const now = planView(ledger, plan.id);
  const running = now.steps.filter((s) => s.status === 'running' || s.status === 'judging');
  const next = done ? '清单做完了，该给主人一条总汇报。'
    : now.status === 'stopped' ? plan.status === 'stopped' ? '清单停着，等主人发话。' : '清单停下了（有一步派不出去），卡已经给主人。'
    : started.length ? `下一步开工了：${now.steps.filter((s) => s.ticket_id && started.includes(s.ticket_id)).map((s) => `「${s.title}」${s.ticket_id}`).join('、')}。`
    : running.length ? `还有 ${running.map((s) => `「${s.title}」`).join('、')} 没判完，做完会再叫你。` : '清单停着，等主人发话。';
  return { ok: true, plan: now, next };
}

// 停下的步骤接上一张票（接手票，或原票续做），没有票的回到等开工；票结束后照常叫醒元判。
function reopen(ledger: Ledger, step: StepRow, ticketId: string | null, at: string): void {
  const db = ledger.db;
  if (ticketId === null) { db.prepare(`UPDATE plan_steps SET status='pending',${RETIRE},ticket_id=NULL,redo_of=NULL,note=NULL,updated_at=? WHERE id=?`).run(at, step.id); return; }
  db.prepare(`UPDATE plan_steps SET status='running',${ticketId === step.ticket_id ? '' : `${RETIRE},`}ticket_id=?,note=NULL,updated_at=? WHERE id=?`).run(ticketId, at, step.id);
  const episode = planRow(ledger, step.plan_id)?.episode_id;
  if (episode) db.prepare('UPDATE tickets SET episode_id=? WHERE id=?').run(episode, ticketId);
}
function activate(ledger: Ledger, planId: string, at: string): void {
  ledger.db.prepare("UPDATE plans SET status='active',stop_reason=NULL,updated_at=? WHERE id=?").run(at, planId);
  ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id LIKE ? AND status='open'").run(`plan:${planId}:stopped:%`);
  showAgain(ledger, { kind: 'plan', id: planId });
}

/** 清单里没做成的那步被换人接手：接手票挂回这一步，不另成一张散单。别的步都没停着，清单就接着跑；还有停着的就照旧停着等主人。返回清单号。 */
export function adoptTakeover(ledger: Ledger, fromId: string, toId: string): string | undefined {
  const step = ledger.db.prepare("SELECT s.* FROM plan_steps s JOIN plans p ON p.id=s.plan_id WHERE s.ticket_id=? AND s.status IN ('running','judging','stopped','dropped') AND p.status<>'done'").get(fromId) as StepRow | undefined;
  if (!step) return undefined;
  const db = ledger.db; const at = new Date().toISOString();
  db.transaction(() => {
    reopen(ledger, step, toId, at);
    const plan = planRow(ledger, step.plan_id) as PlanRow;
    const left = stepRows(ledger, plan.id).find((s) => s.status === 'stopped' || s.status === 'dropped');
    if (!left) { activate(ledger, plan.id, at); return; }
    showAgain(ledger, { kind: 'plan', id: plan.id });
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=? AND status='open'").run(stopCard(plan, step.key));
    // 剩下的那步是主人取消的，没出过卡：补一张，不然清单停着却没人提醒。
    if (!db.prepare("SELECT 1 FROM inbox_items WHERE id LIKE ? AND status='open'").get(`plan:${plan.id}:stopped:%`)) halt(ledger, plan, left, left.note ?? '这一步取消了，后面的步骤还等着它', left.ticket_id);
  })();
  return step.plan_id;
}

/** 主人点「接着做」：停下、取消的步骤重新跑。有票的由 next 定接哪张（已有的接手票、新接手票、原票续做），返回 null 就从头再派。 */
export function resumePlan(ledger: Ledger, planId: string, next: (ticketId: string, note: string | null) => string | null | Rejection): { ok: true; plan: PlanView } | Rejection {
  const plan = planRow(ledger, planId); if (!plan) return no('plan_unknown', `没有这份清单：${planId}`);
  if (plan.status !== 'stopped') return no('plan_not_stopped', plan.status === 'done' ? `「${plan.title}」已经做完了` : `「${plan.title}」正在做`);
  if (stepRows(ledger, planId).some(s => specOf(s).product_bot)) return no('delivery_revision', '请在对话里用原清单和完整要求修订后重新复核');
  // 几步一起成或一起不成：后一步派不出去时，前面已经派的跟着回滚，不留一张停着的清单里跑着的票。
  let refused: Rejection | undefined;
  try {
    ledger.db.transaction(() => {
      const at = new Date().toISOString();
      for (const s of stepRows(ledger, planId).filter((s) => s.status === 'stopped' || s.status === 'dropped')) {
        const to = s.ticket_id === null || specOf(s).bot !== undefined ? null : next(s.ticket_id, s.note);
        if (to !== null && typeof to === 'object') { refused = to; throw new Error(to.text); }
        reopen(ledger, s, to, at);
      }
      activate(ledger, planId, at);
    })();
  } catch (error) { if (refused) return refused; throw error; }
  return { ok: true, plan: planView(ledger, planId) };
}

/** 取消清单时停这一步的票；停稳时靠它认出是清单停的，不是主人单独停的。 */
const cancelOp = (s: StepRow): string => `plan-cancel:${s.id}:${s.ticket_id}`;
/** 主人说不做了：在跑的票请求停止，等判的直接取消，清单停下（取消）。 */
export function cancelPlan(ledger: Ledger, tickets: Tickets, planId: string): { ok: true; plan: PlanView } | Rejection {
  const db = ledger.db;
  const plan = planRow(ledger, planId); if (!plan) return no('plan_unknown', `没有这份清单：${planId}`);
  if (plan.status === 'done') return no('plan_done', `「${plan.title}」已经做完了`);
  const at = new Date().toISOString();
  db.transaction(() => {
    stopDelivery(ledger,plan);
    for (const s of stepRows(ledger, planId)) {
      if (s.status === 'running' && s.ticket_id && specOf(s).bot !== undefined) cancelTicket(ledger, s.ticket_id);
      else if (s.status === 'running' && s.ticket_id) tickets.cancel(cancelOp(s), s.ticket_id);
      // 专岗和没有工人在跑的票当场就结束，这一步跟着取消，不等下一拍：不然主人马上点接着做会漏掉它。
      if (s.status === 'judging' || (s.status === 'running' && s.ticket_id && ticketOf(ledger, s.ticket_id).status === 'ended')) db.prepare("UPDATE plan_steps SET status='dropped',updated_at=? WHERE id=?").run(at, s.id);
    }
    db.prepare("UPDATE plans SET status='stopped',stop_reason='cancelled',updated_at=? WHERE id=?").run(at, planId);
    db.prepare("UPDATE inbox_items SET status='resolved' WHERE id LIKE ? AND status='open'").run(`plan:${planId}:stopped:%`);
  })();
  return { ok: true, plan: planView(ledger, planId) };
}

const lastWords = (files: string[]) => files.length ? `这是最后一步。判过以后这几个文件会自动跟在你那句话后面，不用写路径：${files.join('、')}` : '这是最后一步。';
function wakeText(ledger: Ledger, plan: PlanRow, step: StepRow, ticket: Ticket, timezone: string): string {
  const last = !stepRows(ledger, plan.id).some((s) => afterOf(s).includes(step.key));
  // 没等他点先做的，到最后一步要跟主人说结果时才点明来历。
  const note = last ? doneNote(ledger, [ticket.id], timezone) : null;
  const plain = JSON.parse(ticket.mandate) as { repo?: string | null };
  const head = `清单「${plan.title}」（${plan.id}）的步骤 ${step.key}「${step.title}」${step.redo_of ? '重做后' : ''}结束了：票 ${ticket.id} ${endedLabel(ticket.outcome, plain.repo === null)}。\n这一步要的是：${step.expect}${note ? `\n${note}` : ''}`;
  if (specOf(step).product_bot && step.note) return head+'\n'+dataBlock('review',step.note);
  if (ticket.bot_id) {
    const m = relayMandate(ticket);
    return `${head}\n${m.hand ? `它填的交接单如下，是它自己说的：没填 yes 的、要紧的，打开文件或出处看一眼再判。${last ? lastWords(finalFiles(ledger, plan.id)) : ''}\n${dataBlock('hand_back', JSON.stringify(m.hand))}` : dataBlock('hand_back', (m as { response?: string }).response ?? '没说原因')}`;
  }
  const worker = ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(ticket.id) as { body: string } | undefined;
  return worker ? `${head}\n${dataBlock('worker_result', resultDigest(worker.body, { status: ticket.status, outcome: ticket.outcome, title: ticket.title }))}` : head;
}

// 同一步同一张票可能结束好几次（重做、停下后接着做），每次叫醒按次数编号，不撞号。
type Wake = { id: string; created_at: string; processed: number; turn_id: string | null };
const wakePrefix = (stepId: string, ticketId: string) => `plan:${stepId}:${ticketId}:`;
function wakesOf(ledger: Ledger, stepId: string, ticketId: string): Wake[] {
  const prefix = wakePrefix(stepId, ticketId);
  return ledger.db.prepare("SELECT id,created_at,processed,turn_id FROM inbound WHERE ticket_id=? AND source='plan' AND substr(id,1,?)=? ORDER BY rowid").all(ticketId, prefix.length, prefix) as Wake[];
}
function wake(ledger: Ledger, plan: PlanRow, step: StepRow, ticket: Ticket, at: string, timezone: string, more = ''): void {
  ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at,episode_id) VALUES (?,'plan',?,?,?,?,?)")
    .run(`${wakePrefix(step.id, ticket.id)}${wakesOf(ledger, step.id, ticket.id).length + 1}`, plan.thread_id, ticket.id, wakeText(ledger, plan, step, ticket, timezone) + more, at, plan.episode_id);
}

const TURN_END: Record<TurnOutcome, string> = { replied: '说了话就结束了', silent: '没出声就结束了', failed: '出错了', stopped: '被主人停了', interrupted: '被打断了' };
/** 叫醒元的那一轮收了尾却没判：接下来再叫一次，还是出卡给主人。 */
export type MissedJudge = { plan: string; step: string; ticket: string; turn_id: string; status: TurnOutcome; next: 'rewake' | 'card' };
// 只补叫一次；再不判，或那一轮是主人停的，就出卡，步骤仍等判，主人说一句元照样能判。
function chaseUnjudged(ledger: Ledger, at: string, timezone: string): MissedJudge[] {
  const db = ledger.db; const missed: MissedJudge[] = [];
  for (const s of db.prepare("SELECT s.* FROM plan_steps s JOIN plans p ON p.id=s.plan_id WHERE s.status='judging' AND p.status='active'").all() as (StepRow & { ticket_id: string })[]) {
    const wakes = wakesOf(ledger, s.id, s.ticket_id);
    const last = wakes.at(-1);
    if (!last?.processed) continue;
    const turn = db.prepare("SELECT id,source,status FROM turns WHERE id=? AND status<>'running'").get(last.turn_id) as { id: string; source: string; status: TurnOutcome } | undefined;
    if (!turn) continue;
    const plan = planRow(ledger, s.plan_id) as PlanRow;
    const stopped = turn.source === 'plan' && turn.status === 'stopped';
    const again = !stopped && wakes.filter((w) => w.created_at >= s.updated_at).length === 1;
    if (again) wake(ledger, plan, s, ticketOf(ledger, s.ticket_id), at, timezone, `\n\n上次叫醒你时这一步没判：那一轮${TURN_END[turn.status]}。这次看完必须调 judge_step 给出 pass、redo 或 stop；拿不准就 stop，交给主人。`);
    else if (!db.prepare("INSERT OR IGNORE INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,'alert',?,?,'open',?)")
      .run(`plan:${plan.id}:unjudged:${last.id}`, s.ticket_id, JSON.stringify({ type: 'plan_unjudged', plan_id: plan.id, key: s.key, title: s.title, note: stopped ? '审核被你停止' : '已尝试两次' }), at).changes) continue;
    missed.push({ plan: plan.id, step: s.key, ticket: s.ticket_id, turn_id: turn.id, status: turn.status, next: again ? 'rewake' : 'card' });
  }
  return missed;
}

/** 启动、每次 kick、每次汇报后跑，幂等：票结束的步骤转等判并叫醒元，漏判的补叫或出卡，取消的步骤停掉清单，补开工，全部过了收尾。 */
export function stagePlans(ledger: Ledger, deps: PlanDeps, now = new Date(), timezone = Intl.DateTimeFormat().resolvedOptions().timeZone): { woke: boolean; changed: string[]; missed: MissedJudge[] } {
  const db = ledger.db; const at = now.toISOString(); const changed = new Set<string>(); let woke = false; let missed: MissedJudge[] = [];
  db.transaction(() => {
    // 离开等判的路有好几条（判了、取消、改清单、换人接手），漏判的卡统一在这里收；要赶在下面有步骤重新转等判之前。
    for (const id of db.prepare(`UPDATE inbox_items SET status='resolved' WHERE id GLOB 'plan:*:unjudged:*' AND status='open' AND NOT EXISTS
      (SELECT 1 FROM plan_steps s WHERE s.plan_id=json_extract(body,'$.plan_id') AND s.key=json_extract(body,'$.key') AND s.status='judging') RETURNING json_extract(body,'$.plan_id')`).pluck().all() as string[]) changed.add(id);
    const ended = db.prepare("SELECT s.* FROM plan_steps s JOIN plans p ON p.id=s.plan_id JOIN tickets t ON t.id=s.ticket_id WHERE s.status='running' AND t.status='ended' AND p.status<>'done'").all() as StepRow[];
    for (const s of ended) {
      const plan = planRow(ledger, s.plan_id); const ticket = ticketOf(ledger, s.ticket_id ?? '');
      if (!plan) throw new Error(`清单不存在：${s.plan_id}`);
      const spec=specOf(s);
      if (spec.product_bot && plan.status==='active' && ticket.outcome!=='cancelled') {
        const gate=reviewDelivery(ledger,plan,spec,ticket);
        if(gate.state==='wait') continue;
        changed.add(plan.id);
        if(gate.state==='stop') { halt(ledger,plan,s,gate.note,ticket.id); continue; }
        if(gate.state==='redo'){
          if(s.redo_of || db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE ticket_id=? AND cancel_kind IS NOT 'pause' HAVING COUNT(*)>1").get(ticket.id)){
            halt(ledger,plan,s,gate.note,ticket.id); continue;
          }
          requestSteer(ledger,{ticketId:ticket.id,text:dataBlock('review',gate.note),source:'router',op:'review:'+ticket.id,reopen:true});
          db.prepare('UPDATE plan_steps SET redo_of=ticket_id,note=? WHERE id=?').run(gate.note,s.id);
          continue;
        }
        db.prepare('UPDATE plan_steps SET note=? WHERE id=?').run(gate.note,s.id);
        s.note=gate.note;
      }
      changed.add(plan.id);
      // 主人取消清单、没等工人停稳又点了接着做：这会儿才停稳的是取消那次停的，这一步重新开工，不再停清单。
      if (plan.status === 'active' && ticket.outcome === 'cancelled' && db.prepare('SELECT 1 FROM effects WHERE op_id=?').get(cancelOp(s))) { reopen(ledger, s, null, at); continue; }
      if (ticket.outcome === 'cancelled' || plan.stop_reason === 'cancelled') {
        db.prepare("UPDATE plan_steps SET status='dropped',updated_at=? WHERE id=?").run(at, s.id);
        if (plan.status === 'active') db.prepare("UPDATE plans SET status='stopped',stop_reason='cancelled',updated_at=? WHERE id=?").run(at, plan.id);
        continue;
      }
      // 交接单每条都做到、没留问题、后面还有人接：不叫醒元，直接开下一步。最后一步总由元看过再告诉主人。
      if (spec.bot !== undefined && ticket.outcome === 'done' && clean(relayMandate(ticket).hand) && stepRows(ledger, plan.id).some((o) => afterOf(o).includes(s.key))) {
        db.prepare("UPDATE plan_steps SET status='passed',note=NULL,updated_at=? WHERE id=?").run(at, s.id);
        continue;
      }
      db.prepare("UPDATE plan_steps SET status='judging',updated_at=? WHERE id=?").run(at, s.id);
      wake(ledger, plan, s, ticket, at, timezone);
      woke = true;
    }
    missed = chaseUnjudged(ledger, at, timezone);
    for (const m of missed) { changed.add(m.plan); woke ||= m.next === 'rewake'; }
  })();
  for (const { id, status } of db.prepare("SELECT id,status FROM plans WHERE status='active'").all() as { id: string; status: string }[]) {
    const r = settle(ledger, id, deps);
    if (r.started.length || r.done || planRow(ledger, id)?.status !== status) changed.add(id);
  }
  return { woke, changed: [...changed], missed };
}

/** 这条线上没做完的清单，每步一行，放进每轮的上下文。 */
export function planBlock(ledger: Ledger, threadId: string): string | null {
  const plans = ledger.db.prepare("SELECT id FROM plans WHERE thread_id=? AND status IN ('active','stopped') ORDER BY created_at").all(threadId) as { id: string }[];
  if (!plans.length) return null;
  return dataBlock('plan', plans.map(({ id }) => {
    const p = planView(ledger, id);
    const state = p.status === 'active' ? '进行中' : p.stop_reason === 'cancelled' ? '主人取消了' : '停下了，等主人发话（他让接着做：没做成的那步用 takeover_task 接手它的票，接手票会挂回这一步；要改步骤用 plan 重写）';
    const end = terminalKey(p.steps);
    const paused = new Set(ledger.db.prepare(`SELECT t.id FROM plan_steps s JOIN tickets t ON t.id=s.ticket_id WHERE s.plan_id=? AND ${PAUSED_SQL}`).pluck().all(id) as (string | null)[]);
    return [`清单 ${p.id}「${p.title}」：${state}，第 ${p.rev} 版`, ...p.steps.map((s) => `- ${s.key}「${s.title}」：${paused.has(s.ticket_id) ? '暂停着，等主人点继续' : STEP_WORD[s.status]}${s.key === end ? '（终点）' : ''}；${s.bot ? `专岗 ${s.bot.name}` : s.worker ?? '工人未定'}${s.after.length ? `；等 ${s.after.join('、')}` : ''}${s.ticket_id ? `；票 ${s.ticket_id}` : ''}${s.redo_of ? '；重做过' : ''}${s.note ? `；${s.note}` : ''}`)].join('\n');
  }).join('\n\n'));
}

/** 清单最后一步是专岗做的：主人最后要的就是它交的这几个文件。 */
export function finalFiles(ledger: Ledger, planId: string): string[] {
  const rows = stepRows(ledger, planId);
  let level = rows.filter((s) => !rows.some((o) => afterOf(o).includes(s.key)));
  // 最后一步只核对、没交文件时，交的就是它前面那份。
  while (level.length) {
    const paths = level.flatMap((s) => s.ticket_id && specOf(s).bot !== undefined ? relayMandate(ticketOf(ledger, s.ticket_id)).hand?.outputs.map((o) => o.path) ?? [] : []);
    if (paths.length) return [...new Set(paths)];
    level = rows.filter((s) => level.some((l) => afterOf(l).includes(s.key)));
  }
  return [];
}

/** 看板用：没做完的全给，做完的给最近 5 份。 */
export function planViews(ledger: Ledger): PlanView[] {
  const rows = ledger.db.prepare("SELECT id FROM plans WHERE status<>'done' UNION ALL SELECT id FROM (SELECT id FROM plans WHERE status='done' ORDER BY updated_at DESC LIMIT 5)").all() as { id: string }[];
  return rows.map(({ id }) => planView(ledger, id));
}
