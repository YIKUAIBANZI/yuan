// 没做成的票换人（或同一个人）接着做：新开一张票带 continue_from，新工人读交接包，不从头重做。
// 还没结束的票在原票里换人（ledger/worker-quota.ts 的 switchWorker），不另开：停着的当场换，在跑的先停下、停稳了再换。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEDGER_ONLY_EVENT_KINDS, taskTranscript, type Steer, type TakeoverResponse, type Ticket, type Via, type WorkerEvent } from '@yuan/shared';
import { SYSTEM_TIMEZONE, type Config } from '../config.ts';
import { logFailure } from '../log.ts';
import type { Ledger } from '../ledger/db.ts';
import { Tickets, type ContinueFrom, type InputProduct, type RefProduct } from '../ledger/tickets.ts';
import { ownerSteers, workerSteerText } from '../ledger/steers.ts';
import { isLive, isPaused, isPausing, parked } from '../ledger/pause.ts';
import { setSwitchModel, switchWorker, type ModelFor } from '../ledger/worker-quota.ts';
import { resultDigest } from '../ledger/worker-results.ts';
import { estimateTokens } from '../memory/inject.ts';
import type { AcceptanceCheck } from '../verify/index.ts';
import type { DispatchArgs, Prepared, PrepExtra } from '../agent/tools/tasks.ts';
import { adoptTakeover } from '../agent/plans.ts';
import type { WorkersRegistry } from './registry.ts';
import { peersOf, usedModel } from './peers.ts';
import { namedOn, outOfMoney, workerViews, type WorkerContext } from './status.ts';
import type { BriefPack } from './brief.ts';
import { listArtifacts, workerName } from './task-dir.ts';
import { branchTip, git } from './worktree.ts';

const NOTE_TOKENS = 1500;
const SAID_TOKENS = 800;
const LOG_LINES = 20;
const FILE_LINES = 40;
const REASON_CHARS = 60;

/** 失败或被停的票才能接手；做完的接着改用补一句。 */
export const unfinished = (t: Pick<Ticket, 'status' | 'outcome'>): boolean => t.status === 'ended' && (t.outcome === 'failed' || t.outcome === 'cancelled');
export type Handover = ContinueFrom & { worker: string; reason: string };
export const handoverOf = (mandate: string): Handover | undefined => {
  const from = (JSON.parse(mandate) as { continue_from?: ContinueFrom }).continue_from;
  return from?.worker !== undefined && from.reason !== undefined ? from as Handover : undefined;
};

// 留结尾：handoff.md 往后追加，工人最后说的话也在末尾。
function tail(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  const chars = [...text]; let used = 0; let n = chars.length;
  while (n > 0 && used + estimateTokens(chars[n - 1] as string) <= tokens) used += estimateTokens(chars[--n] as string);
  return `…\n${chars.slice(n).join('')}`;
}
const short = (text: string) => { const c = [...text.trim()]; return c.length > REASON_CHARS ? `${c.slice(0, REASON_CHARS).join('')}…` : c.join(''); };
const lastReport = (ledger: Ledger, id: string) => (ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string } | undefined)?.body;

/** 一句话说清为什么没做完：核实没过的那几条优先，其次 core 记的失败原因、工人出错的原文。 */
export function failReason(ledger: Ledger, ticket: Pick<Ticket, 'id' | 'status' | 'outcome'>): string {
  if (ticket.outcome === 'cancelled') return '被停下了';
  if (isPaused(ticket, new Tickets(ledger).latest(ticket.id))) return '主人换了工人';
  const body = lastReport(ledger, ticket.id);
  const facts = body ? JSON.parse(body) as { result?: string; verification?: { criterion: string; status: string }[] } : {};
  const failed = (facts.verification ?? []).filter(v => v.status === 'fail').map(v => v.criterion);
  if (failed.length) return `核实没过：${failed.join('、')}`;
  const error = (ledger.db.prepare('SELECT error FROM assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1').get(ticket.id) as { error: string | null } | undefined)?.error;
  const why = (facts.result ?? error ?? '').split(/[；\n]/)[0] ?? '';
  return short(why) || '工人没交回结果';
}

const transcriptEvents = (ledger: Ledger, id: string) => ledger.db.prepare(`SELECT e.* FROM worker_events e JOIN assignments a ON a.id=e.assignment_id
  WHERE a.ticket_id=? AND e.kind NOT IN (${LEDGER_ONLY_EVENT_KINDS.map(() => '?').join(',')}) ORDER BY e.id`).all(id, ...LEDGER_ONLY_EVENT_KINDS) as WorkerEvent[];

/**
 * 交给接手工人的交接包：上一个工人是谁、为什么没做完、最后的汇报、分支上的提交和改动摘要、它写的 handoff.md、目录里已有的文件、最后说的话。
 * 只带这几样，不灌完整对话：接手的人从它停下的地方接着做。
 * 主人中途补的话只进过前一个工人的会话，这里带上；另开一张票时只带他自己说的，批过的权限只算在原票上。
 * sameTicket：同一张票里换人，接着用同一个工作目录。
 */
export function handoffText(ledger: Ledger, from: Ticket, sameTicket = false): string {
  const a = new Tickets(ledger).latest(from.id);
  const s = a ? ledger.db.prepare('SELECT cwd,branch,baseline FROM sessions WHERE id=?').get(a.session_id) as { cwd: string | null; branch: string | null; baseline: string | null } : undefined;
  const parts = [`上一个工人：${a ? workerName(ledger, a.worker) : '没开工'}`, `没做完的原因：${failReason(ledger, from)}`];
  const body = lastReport(ledger, from.id);
  if (body) parts.push(`它最后的汇报（core 整理的；「工人说」那段没核实）：\n${resultDigest(body, { status: from.status, outcome: from.outcome, title: from.title, paused: isPaused(from, a) })}`);
  const steers = sameTicket ? ledger.db.prepare("SELECT * FROM steers WHERE ticket_id=? AND status IN ('delivered','adopted') ORDER BY rowid").all(from.id) as Steer[] : ownerSteers(ledger, from.id);
  if (steers.length) parts.push(`开工后补充过的话（接着照做）：\n${tail(steers.map(workerSteerText).join('\n\n'), NOTE_TOKENS)}`);
  const m = JSON.parse(from.mandate) as { repo?: string | null; task_dir?: string };
  if (m.repo && s?.branch && s.baseline && branchTip(m.repo, s.branch) !== null) {
    const range = `${s.baseline}..${s.branch}`;
    const log = git(m.repo, ['log', '--no-decorate', '--format=%h %s', `-${LOG_LINES}`, range, '--']);
    parts.push(log ? `它在分支 ${s.branch} 上的提交（已经在你的工作目录里）：\n${log}` : `它在分支 ${s.branch} 上还没有提交。`);
    const stat = git(m.repo, ['diff', '--no-ext-diff', '--no-textconv', '--stat', range, '--']);
    if (stat) parts.push(`改动摘要：\n${stat}`);
    const note = git(m.repo, ['diff', '--no-ext-diff', '--no-textconv', '--unified=0', range, '--', 'handoff.md']).split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).map(l => l.slice(1)).join('\n');
    if (note) parts.push(`它在 handoff.md 里写下的：\n${tail(note, NOTE_TOKENS)}`);
    const dirty = s.cwd && existsSync(s.cwd) ? git(s.cwd, ['status', '--short']) : '';
    if (dirty) parts.push(`它没提交的改动（${sameTicket ? '就在你的工作目录里' : `留在 ${s.cwd}，不在你的分支里`}）：\n${dirty}`);
  }
  if (m.repo === null && m.task_dir !== undefined && existsSync(m.task_dir)) {
    const files = listArtifacts(m.task_dir, { unreadable: (path, error) => logFailure(ledger.dataDir, SYSTEM_TIMEZONE, 'artifact_dir_unreadable', error, { ticket_id: from.id, path }) }).map(f => f.path);
    parts.push(files.length ? `它留下的文件：\n${files.slice(0, FILE_LINES).join('\n')}` : `它的目录 ${m.task_dir} 里还没有文件。`);
    const note = join(m.task_dir, 'handoff.md');
    if (existsSync(note)) parts.push(`它写的 handoff.md：\n${tail(readFileSync(note, 'utf8'), NOTE_TOKENS)}`);
  }
  const said = taskTranscript(transcriptEvents(ledger, from.id)).flatMap(e => e.kind === 'said' ? [e.text] : []).slice(-3).join('\n\n');
  if (said) parts.push(`它最后说的话：\n${tail(said, SAID_TOKENS)}`);
  return parts.join('\n\n');
}

/** 接手的那张票；没人接就是 undefined。 */
export function successorOf(ledger: Ledger, id: string): { id: string; worker: string } | undefined {
  return ledger.db.prepare(`SELECT t.id,(SELECT worker FROM assignments WHERE ticket_id=t.id ORDER BY rowid DESC LIMIT 1) AS worker FROM tickets t
    WHERE json_extract(t.mandate,'$.continue_from.ticket_id')=? AND json_extract(t.mandate,'$.continue_from.worker') IS NOT NULL ORDER BY t.rowid DESC LIMIT 1`).get(id) as { id: string; worker: string } | undefined;
}
/** 一路接手下来最后那张。 */
export function lastSuccessor(ledger: Ledger, id: string): { id: string; worker: string } | undefined {
  let last: { id: string; worker: string } | undefined;
  for (let next = successorOf(ledger, id); next; next = successorOf(ledger, next.id)) last = next;
  return last;
}
/** 全部「谁被谁接手」，list 一次取好。 */
export function successors(ledger: Ledger): Map<string, { id: string; worker: string }> {
  const rows = ledger.db.prepare(`SELECT json_extract(t.mandate,'$.continue_from.ticket_id') AS src,t.id,(SELECT worker FROM assignments WHERE ticket_id=t.id ORDER BY rowid DESC LIMIT 1) AS worker FROM tickets t
    WHERE json_extract(t.mandate,'$.continue_from.worker') IS NOT NULL ORDER BY t.rowid`).all() as { src: string; id: string; worker: string }[];
  return new Map(rows.map(r => [r.src, { id: r.id, worker: r.worker }]));
}

export type Hop = { from: string; to: string; worker: string; next: string; reason: string; at: string };
/** 这张票往前的每一次换人，最早的在前。 */
export function hops(ledger: Ledger, id: string): Hop[] {
  const t = new Tickets(ledger); const out: Hop[] = [];
  const seen = new Set<string>();
  let cur = t.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const h = handoverOf(cur.mandate); if (!h) break;
    out.unshift({ from: h.ticket_id, to: cur.id, worker: h.worker, next: t.latest(cur.id)?.worker ?? '', reason: h.reason, at: cur.created_at });
    cur = t.get(h.ticket_id);
  }
  return out;
}

/** 元推荐的接手人：现在能派、和原来那个水平相近的优先；没有就跟原来不同、不同家的优先（同一家多半卡在同一处），次序照主人排的。给了票就按它在票上用的型号比。 */
export function recommendWorker(ctx: WorkerContext, workers: WorkersRegistry, now: Date, from: string, ticket?: Ticket): { worker: string; model?: string; why: string } | null {
  const views = workerViews(ctx, workers, now); const was = views.find(v => v.name === from);
  const model = usedModel(ctx, workers, from, ticket); const peer = peersOf(ctx, workers, from, now, model)[0];
  if (peer) return { worker: peer.worker, model: peer.model, why: `${views.find(v => v.name === peer.worker)?.family} 现在能派，${peer.model} 和 ${model} 水平相近` };
  const free = views.filter(v => v.status.ok && v.name !== from && !outOfMoney(ctx.ledger, v.name));
  const pick = free.find(v => v.family !== was?.family) ?? free[0];
  if (!pick) return null;
  return { worker: pick.name, why: `${pick.family}现在能派${was && pick.family !== was.family ? `，和 ${was.family} 不是一家，换个路子` : ''}；擅长${pick.note}` };
}

/** 换工人能选的人：推荐的在最前，再是别的能派的；没做成的票多一个原来那个续做。 */
export function takeoverChoices(ledger: Ledger, ctx: WorkerContext, workers: WorkersRegistry, now: Date, ticket: Ticket): TakeoverResponse {
  const a = new Tickets(ledger).latest(ticket.id); const was = a?.worker ?? ''; const again = unfinished(ticket);
  const rec = recommendWorker(ctx, workers, now, was, ticket);
  const free = workerViews(ctx, workers, now).filter(v => v.status.ok).map(v => v.name);
  const peers = peersOf(ctx, workers, was, now, usedModel(ctx, workers, was, ticket)).map(p => p.worker);
  const order = [...new Set([...rec ? [rec.worker] : [], ...again && free.includes(was) ? [was] : [], ...peers, ...free.filter(n => n !== was)])];
  return { worker: was, ...(again || (!isLive(a) && !isPaused(ticket, a))) && { reason: failReason(ledger, ticket) }, options: order.map(name => ({ worker: name, ...name === rec?.worker && { recommended: true, why: rec.why }, ...name === was && { same: true } })) };
}

// 账本里票的这几列 shared 的 Ticket 没列。
type TicketRow = Ticket & { brief: string | null; acceptance: string | null; origin_via: Via | null };
type FromMandate = { repo?: string | null; paths?: string[]; completion?: string[]; declared_actions?: string[]; tools?: string[]; asked?: string; allow_test_edits?: boolean; verify_level?: number; src_event_ids?: string[]; inputs?: InputProduct[]; refs?: RefProduct[] };
export type Takeover = { ok: true; ticket_id: string; worker: string; text: string } | { ok: false; code: string; text: string };

/**
 * 看板的「接着做」和元的 takeover_task 共用：照原票的目标、仓库、完成标准另开一张接手票，派给 worker。
 * 主人原话、背景、流程沿用原票那份，只换上新的交接包；同一张票只接手一次，再点回同一张接手票。
 * 没结束的票不另开：在原票里换给 worker，返回的 ticket_id 就是原票；在跑的先请它停下，停稳了才换。
 * 型号：model 是主人点名的；没点名时，这个工人在原票上用过的接着用，否则照 modelFor 找水平相近的。
 */
export function takeOver(o: { ledger: Ledger; report?: Config['report']; prepare: (args: DispatchArgs, extra: PrepExtra) => Prepared; modelFor?: ModelFor }, fromId: string, worker: string, model?: string): Takeover {
  const t = new Tickets(o.ledger, o.report);
  const from = t.get(fromId) as TicketRow | undefined;
  if (!from || from.bot_id) return { ok: false, code: 'takeover_unknown', text: `没有这张票：${fromId}` };
  const was = t.latest(from.id)?.worker ?? '';
  const say = (to: string, next: string) => ({ ok: true as const, ticket_id: to, worker: next, text: `「${from.title}」交给 ${workerName(o.ledger, next)} 接着做（${workerName(o.ledger, was)} 没做完：${failReason(o.ledger, from)}）` });
  const taken = successorOf(o.ledger, from.id);
  if (taken) { adoptTakeover(o.ledger, from.id, lastSuccessor(o.ledger, from.id)?.id ?? taken.id); return say(taken.id, taken.worker); }
  const inPlace = () => model !== undefined ? { model } : o.modelFor?.(from, was, worker);
  const a = t.latest(from.id); const wasName = workerName(o.ledger, was);
  if (a && isLive(a)) {
    if (worker === was) return { ok: false, code: 'takeover_same_worker', text: `「${from.title}」现在就是 ${wasName} 在做，没换人` };
    o.ledger.db.transaction(() => {
      setSwitchModel(o.ledger, from.id, worker, inPlace());
      t.pause(`switch:${a.id}`, from.id, worker);
    })();
    return { ok: true, ticket_id: from.id, worker, text: `「${from.title}」先让 ${wasName} 停下，停稳了换 ${workerName(o.ledger, worker)} 在同一单里接着做` };
  }
  if (isPausing(a)) return { ok: false, code: 'takeover_stopping', text: `「${from.title}」正在暂停，停稳了再换` };
  const state = parked(o.ledger, from, a);
  if (a && state) {
    if (worker === was) return { ok: false, code: 'takeover_same_worker', text: state === 'quota' ? `「${from.title}」停在 ${wasName} 的额度上，没换人：到重置时间它会自己接着做；要它现在就试，用补一句；要换人，点名另一个工人`
      : `「${from.title}」停在 ${wasName} 手上，没换人：要它接着做用补一句，要换人点名另一个工人` };
    const why = failReason(o.ledger, from);
    o.ledger.db.transaction(() => {
      setSwitchModel(o.ledger, from.id, worker, inPlace());
      switchWorker(o.ledger, t.get(from.id) as Ticket, a, worker);
    })();
    return { ...say(from.id, worker), text: `「${from.title}」换 ${workerName(o.ledger, worker)} 在同一单里接着做（${wasName}：${why}）` };
  }
  if (from.status !== 'ended') return { ok: false, code: 'takeover_waiting', text: `「${from.title}」在等主人回话、批准或确认停止，先处理那一项再换人` };
  if (!unfinished(from)) return { ok: false, code: 'takeover_not_failed', text: `「${from.title}」不是没做成的单，也没停着；做完的要接着改，用补一句` };
  const m = JSON.parse(from.mandate) as FromMandate;
  const pick = model !== undefined ? { model } : namedOn(o.ledger, from, worker) ?? o.modelFor?.(from, was, worker);
  const args: DispatchArgs = { title: from.title, goal: from.goal, worker, ...m.repo ? { repo: m.repo, paths: m.paths ?? [], ...m.completion && { completion: m.completion }, ...m.verify_level !== undefined && { verify_level: m.verify_level } } : {},
    ...m.declared_actions?.length && { actions: m.declared_actions }, ...m.tools?.length && { tools: m.tools }, ...m.asked !== undefined && { asked: m.asked },
    ...pick,
    ...from.acceptance && { acceptance: JSON.parse(from.acceptance) as AcceptanceCheck[] }, ...m.allow_test_edits && { allow_test_edits: true } };
  const r = o.prepare(args, { inputs: (m.inputs ?? []).map(i => i.ticket_id), continueFrom: from.id, srcEventIds: m.src_event_ids ?? [], threadId: from.origin_thread_id ?? 'thr-main' });
  if (!r.ok) return { ok: false, code: r.code, text: r.text };
  const handoff = r.input.brief ? (JSON.parse(r.input.brief) as { handoff?: string }).handoff : undefined;
  // 他中途补的话跟着原话走：接手这张票的代答和交付检查只看得到这一份。
  const old = from.brief ? JSON.parse(from.brief) as BriefPack : undefined;
  const brief = old ? JSON.stringify({ ...old, owner: [...old.owner, ...ownerSteers(o.ledger, from.id).map(s => s.text)], switched: undefined, ...handoff !== undefined && { handoff } }) : r.input.brief;
  const ticket = o.ledger.db.transaction(() => {
    const ticket = t.dispatch(`takeover:${from.id}`, { ...r.input, ...m.refs && { refs: m.refs }, ...brief !== undefined && { brief }, ...from.origin_via && { originVia: from.origin_via } });
    adoptTakeover(o.ledger, from.id, ticket.id);
    return ticket;
  })();
  return say(ticket.id, worker);
}
