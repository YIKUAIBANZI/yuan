import { ACTIVITY_SOURCES, MAIN_CONV, isAlready, stepSummary } from '@yuan/shared';
import type { ActivitiesResponse, ActivityDetail, ActivityItem, ActivityRound, ActivitySource, ActivityState, AgentStep, InboundFile } from '@yuan/shared';
import { withoutFileLines } from '../agent/attachments.ts';
import { filesFor, stepsFor } from '../agent/turns.ts';
import type { TurnSource } from '../agent/types.ts';
import { botOfConv } from '../bots/store.ts';
import { NON_WORK_TOOLS } from '../episodes/episodes.ts';
import type { Ledger } from '../ledger/db.ts';
import { live } from '../versions/index.ts';
import { ownerConv } from './record.ts';
import { linkedTickets, type LinkedTicket } from './tickets.ts';
import { clip } from './text.ts';

// 活动日志的投影：从 turns、agent_steps、tickets 现算。一轮一轮并成一件，再判走到哪了。

type Round = { id: string; source: TurnSource; status: string; started_at: string; ended_at: string | null; conv: string | null };
type Group = { id: string; at: string; rounds: Round[]; title: string | null; result: string | null };
type Said = { id: string; turn_id: string; source: string; ticket_id: string | null; schedule_name: string | null; body: string | null; conv: string | null; pulse: string | null; pulsed: number;
  /** 说的是哪几张票；工人汇报一条可能带几张。 */
  tickets: string[] };
/** 一件事连同判断它要的那些：列表取 item，复盘和写标题的还要别的几样。 */
export type Activity = {
  item: ActivityItem; rounds: Round[]; rateId: string;
  /** 主人标它（👎 或写了话）的时刻。 */
  markedAt: string | null;
  /** 它派出去的票；做元交来的活时，手上那张在 doing。 */
  tickets: LinkedTicket[]; doing: LinkedTicket[];
  said: Said[];
  listed: boolean;
};

const PAGE = 30;
const IN = 'IN (SELECT value FROM json_each(?))';
const ROUNDS = 'SELECT t.id,t.source,t.status,t.started_at,t.ended_at,t.conv,COALESCE(a.root_id,t.id) AS root,a.title,a.result FROM turns t LEFT JOIN activities a ON a.turn_id=t.id';
type RoundRow = Round & { root: string; title: string | null; result: string | null };

/** 并成一件一件的，新的在前；同一刻的按号排，翻页才不漏不重。 */
function group(rows: RoundRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const { root, title, result, ...round } of rows) {
    const g = groups.get(root) ?? { id: root, at: '', rounds: [], title: null, result: null };
    groups.set(root, g);
    g.rounds.push(round);
    if (round.id === root) { g.title = title; g.result = result; }
  }
  for (const g of groups.values()) {
    const running = g.rounds.find((r) => r.status === 'running');
    g.at = running ? running.started_at : g.rounds.reduce((at, r) => { const end = r.ended_at ?? r.started_at; return end > at ? end : at; }, '');
  }
  return [...groups.values()].sort((a, b) => a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1);
}
function groupsOf(ledger: Ledger, conv: string): Group[] {
  return group(ledger.db.prepare(`${ROUNDS} WHERE ${conv === MAIN_CONV ? 't.conv IS NULL OR' : 't.conv=? OR'} t.conv IN (SELECT id FROM conversations WHERE kind='side' AND parent_id=?) ORDER BY t.started_at,t.rowid`)
    .all(...(conv === MAIN_CONV ? [conv] : [conv, conv])) as RoundRow[]);
}

/** 一批事要的行一次取齐，在内存里判。票的来历要看全部的票，由调用方取一次。 */
function assemble(ledger: Ledger, groups: Group[], tickets: LinkedTicket[]): Activity[] {
  const { db } = ledger;
  const turns = JSON.stringify(groups.flatMap((g) => g.rounds.map((r) => r.id)));
  const all = <T>(sql: string) => db.prepare(sql).all(turns) as T[];
  const have = (sql: string) => new Set(db.prepare(sql).pluck().all(turns) as string[]);
  const steps = byTurn(all<{ turn_id: string } & Pick<AgentStep, 'tool' | 'verb' | 'title' | 'status'>>(`SELECT turn_id,tool,verb,title,status FROM agent_steps WHERE turn_id ${IN} ORDER BY rowid`).filter((s) => !NON_WORK_TOOLS.has(s.tool)));
  const delivered = byTurn(all<{ turn_id: string; name: string }>(`SELECT turn_id,name FROM agent_files WHERE turn_id ${IN} ORDER BY rowid`));
  const receipted = have(`SELECT DISTINCT turn_id FROM action_receipts WHERE turn_id ${IN}`);
  const waiting = have(`SELECT turn_id FROM waits WHERE status='open' AND turn_id ${IN}`);
  // 只有主人的话和专岗那几句要正文；汇报、工人数据的正文很大，这里用不上。
  const words = all<Omit<Said, 'tickets'>>(`SELECT i.id,i.turn_id,i.source,i.ticket_id,i.schedule_name,i.conv,CASE WHEN i.source IN ('chat','schedule') OR i.id LIKE 'answer:%' THEN i.body END AS body,p.title AS pulse,p.id IS NOT NULL AS pulsed
    FROM inbound i LEFT JOIN pulse_runs p ON p.inbound_id=i.id WHERE i.turn_id ${IN} ORDER BY i.rowid`);
  const reported = groupBy(db.prepare(`SELECT DISTINCT b.inbound_id,r.ticket_id FROM report_batches b JOIN json_each(b.fact_ids) f JOIN report_facts r ON r.id=f.value WHERE b.inbound_id ${IN}`)
    .all(JSON.stringify(words.filter((w) => w.source === 'report').map((w) => w.id))) as { inbound_id: string; ticket_id: string }[], (r) => r.inbound_id);
  const said = byTurn(words.map((w): Said => ({ ...w, tickets: w.ticket_id ? [w.ticket_id] : reported.get(w.id)?.map((r) => r.ticket_id) ?? [] })));
  const marks = byTurn(all<{ turn_id: string; signal: string; detail: string; at: string }>(`SELECT target_id AS turn_id,signal,detail,at FROM feedback WHERE target_kind='reply' AND (detail='button' OR signal='correct') AND target_id ${IN} ORDER BY id`));
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const byOrigin = byTurn(tickets.flatMap((t) => t.turn === null ? [] : [{ ...t, turn_id: t.turn }]));
  const files = filesIn(ledger, [...said.values()].flat());

  return groups.map((g): Activity => {
    const root = g.rounds[0] as Round;
    const some = (set: { has(id: string): boolean }) => g.rounds.some((r) => set.has(r.id));
    const heard = g.rounds.flatMap((r) => said.get(r.id) ?? []);
    const first = said.get(root.id) ?? [];
    const own = g.rounds.flatMap((r) => byOrigin.get(r.id) ?? []);
    const doing = [...new Set(heard.flatMap((w) => w.source === 'assign' && w.ticket_id ? [w.ticket_id] : []))].flatMap((id) => byId.get(id) ?? []);
    // 最后那张票之后主人又开口、它又动了手的几轮。只是叫停、或本来就没事可做的那轮不算接着做。
    const lastTicket = doing.length ? undefined : own.at(-1);
    const later = lastTicket ? g.rounds.slice(g.rounds.findIndex((r) => r.id === lastTicket.turn) + 1)
      .filter((r) => r.source === 'chat' && r.status === 'replied' && (delivered.has(r.id) || (steps.get(r.id) ?? []).some((s) => s.tool !== 'cancel_task' && s.status === 'done' && !isAlready(s)))) : [];
    const state = stateOf(g.rounds, [...own, ...doing], { waiting: some(waiting), done: some(delivered) || some(receipted), later: later.some((r) => delivered.has(r.id)) ? 'done' : later.length ? 'replied' : null });
    // 标过的那轮优先：后面又来了汇报，主人先前的 👎 和那句话还在它身上。
    const spoke = g.rounds.findLast((r) => marks.has(r.id)) ?? g.rounds.findLast((r) => r.status === 'replied') ?? g.rounds.at(-1) as Round;
    const mine = marks.get(spoke.id) ?? [];
    const rating = mine.findLast((m) => m.detail === 'button')?.signal as ActivityItem['rating'] | undefined;
    const note = mine.findLast((m) => m.signal === 'correct');
    const byOwner = root.source === 'chat';
    const listed = byOwner ? some(steps) || some(delivered) || own.length > 0 || g.title !== null || state === 'failed' || state === 'stopped' : root.source !== 'opener' || state === 'failed';
    const source = sourceOf(root, first);
    return {
      item: { id: g.id, state, source, title: g.title ?? didOf({ named: byOwner ? null : saidOf(first, byId, files), files: g.rounds.flatMap((r) => delivered.get(r.id)?.map((f) => f.name) ?? []), tasks: own.map((t) => t.title), steps: g.rounds.flatMap((r) => steps.get(r.id) ?? []), state, source }),
        result: g.result, at: g.at, rating: rating ?? null, note: note?.detail ?? null },
      rounds: g.rounds, rateId: spoke.id, markedAt: mine.filter((m) => m.signal === 'reject' || m.signal === 'correct').at(-1)?.at ?? null,
      tickets: own, doing, said: heard, listed,
    };
  });
}

/** 模型还没写、写不出时的标题：定时和元交来的有名字，主人聊天叫起的看它动了什么手。主人的原话不当标题，那样列出来就是聊天记录。 */
function didOf(a: { named: string | null; files: string[]; tasks: string[]; steps: Pick<AgentStep, 'tool' | 'verb' | 'title' | 'status'>[]; state: ActivityState; source: ActivitySource }): string {
  if (a.named) return clip(a.named.replaceAll('\n', '、'), 60);
  if (a.files.length) return clip(`交了 ${[...new Set(a.files)].join('、')}`, 60);
  if (a.tasks.length) return clip(`派出去：${[...new Set(a.tasks)].join('、')}`, 60);
  if (a.steps.length) return clip(stepSummary(a.steps), 60);
  return a.source !== 'chat' ? ACTIVITY_SOURCES[a.source] : a.state === 'stopped' ? '还没动手就停了' : '没答上来';
}
function stateOf(rounds: Round[], tickets: LinkedTicket[], saw: { waiting: boolean; done: boolean; later: 'done' | 'replied' | null }): ActivityState {
  if (rounds.some((r) => r.status === 'running') || tickets.some((t) => t.status !== 'ended' && (t.status !== 'waiting_user' || t.paused))) return 'running';
  if (saw.waiting || tickets.some((t) => t.status === 'waiting_user')) return 'wait';
  const last = rounds.at(-1)?.status;
  if (last === 'failed' || last === 'interrupted') return 'failed';
  if (last === 'stopped') return 'stopped';
  const outcome = tickets.at(-1)?.outcome;
  if ((outcome === 'failed' || outcome === 'cancelled') && saw.later) return saw.later;
  if (outcome === 'failed') return 'failed';
  if (outcome === 'cancelled') return 'stopped';
  if (saw.done || tickets.some((t) => t.outcome === 'done')) return 'done';
  return last === 'silent' ? 'silent' : 'replied';
}

// 每小时一拍也走定时那条路进来，但不是主人定的时。
const sourceOf = (round: Round, said: Said[]): ActivitySource =>
  round.source === 'plan' || round.source === 'data' ? 'self' : round.source === 'schedule' && said.some((s) => s.pulsed) ? 'self' : round.source;

/** 叫起这一轮的那句：主人的原话、定时叫什么、票的标题。到岗没有。 */
function saidOf(said: Said[], tickets: Map<string, LinkedTicket>, files: Map<string, InboundFile[]>): string | null {
  const chats = said.filter((s) => s.source === 'chat');
  const lines = chats.length ? chats.map((s) => withoutFileLines(s.body ?? '', files.get(s.id) ?? []))
    : said.map((s) => s.source === 'schedule' ? s.pulse ?? s.schedule_name : s.body !== null ? (JSON.parse(s.body) as { text?: string }).text : s.tickets.flatMap((id) => tickets.get(id)?.title ?? []).join('、'));
  return lines.map((l) => l?.trim()).filter(Boolean).join('\n') || null;
}
function filesIn(ledger: Ledger, said: Said[]): Map<string, InboundFile[]> {
  const rows = ledger.db.prepare(`SELECT * FROM inbound_files WHERE inbound_id ${IN}`).all(JSON.stringify(said.filter((s) => s.source === 'chat').map((s) => s.id))) as (InboundFile & { inbound_id: string })[];
  return groupBy(rows, (f) => f.inbound_id);
}
function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) { const k = key(r); const list = out.get(k); if (list) list.push(r); else out.set(k, [r]); }
  return out;
}
const byTurn = <T extends { turn_id: string }>(rows: T[]) => groupBy(rows, (r) => r.turn_id);

// 翻页的游标对外是不透明的一串：上一页最后那件的时刻和号。
const cursorOf = (item: ActivityItem) => Buffer.from(`${item.at}|${item.id}`).toString('base64url');
function after(cursor: string): (g: Group) => boolean {
  const [at = '', id = ''] = Buffer.from(cursor, 'base64url').toString().split('|');
  return (g) => g.at < at || (g.at === at && g.id < id);
}

/** 一条对话的全部：轮并成件，加上全部的票（一张票是谁派的要看全了才知道）。 */
type Log = { groups: Group[]; tickets: LinkedTicket[] };
const logOf = (ledger: Ledger, conv: string): Log => ({ groups: groupsOf(ledger, conv), tickets: linkedTickets(ledger.db) });

/** 从新到旧找 keep 的，满 limit 件就停。只聊天的轮不列，一批里可能一件都没有，所以越取越多。 */
export function findActivities(ledger: Ledger, conv: string, limit: number, keep: (a: Activity) => boolean = () => true): Activity[] {
  return find(ledger, logOf(ledger, conv), limit, keep);
}
function find(ledger: Ledger, { groups, tickets }: Log, limit: number, keep: (a: Activity) => boolean): Activity[] {
  const out: Activity[] = [];
  for (let from = 0, size = limit * 2; from < groups.length && out.length < limit; from += size, size *= 2)
    out.push(...assemble(ledger, groups.slice(from, from + size), tickets).filter((a) => a.listed && keep(a)));
  return out.slice(0, limit);
}

/** 主人标过的，新的在前；从反馈倒着找，不用翻遍历史。 */
export function markedActivities(ledger: Ledger, conv: string, { groups, tickets }: Log = logOf(ledger, conv)): Activity[] {
  const turns = new Set(ledger.db.prepare("SELECT target_id FROM feedback WHERE target_kind='reply' AND ((detail='button' AND signal='reject') OR signal='correct')").pluck().all() as string[]);
  return assemble(ledger, groups.filter((g) => g.rounds.some((r) => turns.has(r.id))), tickets).filter((a) => a.listed && a.markedAt !== null);
}

export const reviewedAt = (ledger: Ledger, conv: string): string | null => (ledger.db.prepare('SELECT at FROM activity_reviews WHERE conv=?').pluck().get(conv) as string | undefined) ?? null;

export function listActivities(ledger: Ledger, conv: string, before?: string): ActivitiesResponse {
  const log = logOf(ledger, conv);
  const found = find(ledger, before === undefined ? log : { ...log, groups: log.groups.filter(after(before)) }, PAGE + 1, () => true).map((a) => a.item);
  const items = found.slice(0, PAGE);
  const since = reviewedAt(ledger, conv) ?? '';
  return { items, next: found.length > PAGE ? cursorOf(items.at(-1) as ActivityItem) : null, marked: markedActivities(ledger, conv, log).filter((a) => (a.markedAt ?? '') > since).length };
}

/** 这一轮所在的那件事；直连对话的、不认识的是 undefined。 */
export function activityOf(ledger: Ledger, turnId: string): Activity | undefined {
  const { db } = ledger;
  const root = db.prepare('SELECT COALESCE(a.root_id,t.id) FROM turns t LEFT JOIN activities a ON a.turn_id=t.id WHERE t.id=?').pluck().get(turnId) as string | undefined;
  if (root === undefined) return undefined;
  const groups = group(db.prepare(`${ROUNDS} WHERE t.id IN (SELECT ? UNION SELECT turn_id FROM activities WHERE root_id=?) ORDER BY t.started_at,t.rowid`).all(root, root) as RoundRow[]);
  const activity = assemble(ledger, groups, linkedTickets(db))[0];
  return activity && ownerOf(ledger, activity) !== null ? activity : undefined;
}
export const ownerOf = (ledger: Ledger, a: Activity): string | null => ownerConv(ledger.db, a.rounds[0]?.conv);

export function activityDetail(ledger: Ledger, turnId: string): ActivityDetail | undefined {
  const a = activityOf(ledger, turnId);
  if (!a) return undefined;
  const ids = a.rounds.map((r) => r.id);
  const steps = stepsFor(ledger, ids);
  const files = filesFor(ledger, ids);
  const attached = filesIn(ledger, a.said);
  const tickets = new Map(linkedTickets(ledger.db, a.said.flatMap((s) => s.tickets)).map((t) => [t.id, t]));
  const model = ledger.db.prepare("SELECT COALESCE((SELECT NULLIF(label,'') FROM brain_models WHERE id=c.provider),c.model) FROM model_calls c WHERE c.turn_id=? AND c.role='brain' ORDER BY c.id DESC LIMIT 1").pluck();
  return { ...a.item, rate_id: a.rateId, tasks: a.tickets.map(({ id, title, word }) => ({ id, title, word })), role: roleOf(ledger, a),
    rounds: a.rounds.map((r): ActivityRound => {
      const said = a.said.filter((s) => s.turn_id === r.id);
      const from = said.find((s) => s.source === 'chat' || s.source === 'schedule');
      return { turn_id: r.id, source: sourceOf(r, said), started_at: r.started_at, ended_at: r.ended_at, said: saidOf(said, tickets, attached),
        jump: from ? { event_id: from.id, conv: from.conv ?? MAIN_CONV } : null, steps: steps[r.id] ?? [], files: files[r.id] ?? [], model: (model.get(r.id) as string | undefined) ?? null };
    }) };
}

function roleOf(ledger: Ledger, a: Activity): ActivityDetail['role'] {
  const version = ledger.db.prepare('SELECT role_version FROM activities WHERE turn_id=?').pluck().get(a.item.id) as number | null | undefined;
  const conv = a.rounds[0]?.conv;
  const bot = conv ? botOfConv(ledger.db, conv) : undefined;
  const now = bot && live(ledger, `bot:${bot.id}:role`);
  if (!version || !bot || !now) return null;
  // 改过、还没开过轮的那版还没记进去，下一轮开时才落。
  return { version, latest: now.body === bot.role ? now.version : now.version + 1 };
}
