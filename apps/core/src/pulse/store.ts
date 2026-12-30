import type Database from 'better-sqlite3';
import type { BotPulseView, PulseRunView, PulseView } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { PAUSED_SQL } from '../ledger/assignments.ts';
import { endedLabel, liveLabel } from '../ledger/worker-results.ts';
import { clock, localDate, parseAt } from '../scheduler/timing.ts';
import { getSetting } from '../settings/store.ts';
import { oneLine } from '../agent/data.ts';

// 每判一次落一行，哪怕什么都没起：最新一行的时刻就是下一拍的起点，重启接得上。
// 专岗的回头看（follow.ts）也记在这张表：bot_id 有值的是专岗的，空的是元的。do、watch 只有元有，follow 只有专岗有，idle 两边都有。

export type PulseKind = 'idle' | 'do' | 'watch' | 'follow';
export type PulseOutcome = 'sent' | 'silent' | 'failed';

export const DAY_MAX = 3;
/** 白天：一拍能出声、能去「看」的钟点。23 点到零点只判「先做」。 */
export const HOURS = [8, 23] as const;
/** 夜里主人这么久内说过话就算醒着，先做的结果不压到早上。 */
export const AWAKE_MS = 30 * 60_000;
/** 主线定时这么久内要到，先做的结果等它说完再说。 */
const SOON_MS = 15 * 60_000;
const RUNS = 7;

/** 主人时区里往前数 days 天的那天零点。 */
export function localMidnight(now: Date, timezone: string, days = 0): Date {
  const d = new Date(`${localDate(now, timezone)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return parseAt(`${d.toISOString().slice(0, 10)} 00:00`, timezone) as Date;
}

/** 主人时区在白天之外。 */
export function night(now: Date, timezone: string): boolean {
  const hour = Number(clock(now, timezone).slice(0, 2));
  return hour < HOURS[0] || hour >= HOURS[1];
}

/** MM-DD HH:mm，主人时区。 */
export const stamp = (iso: string, timezone: string) => { const d = new Date(iso); return `${localDate(d, timezone).slice(5)} ${clock(d, timezone)}`; };

/** 元的；专岗看过一眼不能推迟元的下一拍。 */
export function lastPulseAt(ledger: Ledger, kind?: PulseKind): string | null {
  const q = kind ? ledger.db.prepare('SELECT MAX(at) AS at FROM pulse_runs WHERE bot_id IS NULL AND kind=?').bind(kind) : ledger.db.prepare('SELECT MAX(at) AS at FROM pulse_runs WHERE bot_id IS NULL');
  return (q.get() as { at: string | null }).at;
}

export function insertPulse(ledger: Ledger, r: { at: Date; kind: PulseKind; title?: string; srcEventId?: string; manual?: boolean; botId?: string }): number {
  return Number(ledger.db.prepare('INSERT INTO pulse_runs (at,kind,title,src_event_id,manual,bot_id) VALUES (?,?,?,?,?,?)')
    .run(r.at.toISOString(), r.kind, r.title ?? null, r.srcEventId ?? null, r.manual ? 1 : 0, r.botId ?? null).lastInsertRowid);
}

export function setPulseInbound(ledger: Ledger, id: number, inboundId: string): void {
  ledger.db.prepare('UPDATE pulse_runs SET inbound_id=? WHERE id=?').run(inboundId, id);
}

/** 没起轮就收尾的那一行：看了没挑出东西，或者搜挂了。 */
export function finishPulse(ledger: Ledger, id: number, outcome: PulseOutcome): void {
  ledger.db.prepare('UPDATE pulse_runs SET outcome=? WHERE id=?').run(outcome, id);
}

/** 从 since 起「算数」的几条：起了先做的，和看到了真说出口的。看了没话说的不算。 */
export function countedSince(ledger: Ledger, since: Date): number {
  return (ledger.db.prepare("SELECT COUNT(*) AS n FROM pulse_runs WHERE at>=? AND (kind='do' OR (kind='watch' AND outcome='sent'))")
    .get(since.toISOString()) as { n: number }).n;
}

/** 一天几条的名额占了几个：算数的，加上看到了、还可能说出口的（没收尾，或没说成等着重试）。收尾时没话说就把名额还回来。 */
export function takenSince(ledger: Ledger, since: Date): number {
  const { n } = ledger.db.prepare(`SELECT COUNT(*) AS n FROM pulse_runs p WHERE at>=? AND kind='watch' AND (outcome IS NULL
    OR (outcome='failed' AND EXISTS (SELECT 1 FROM inbound i WHERE i.id=p.inbound_id AND i.processed=0)))`).get(since.toISOString()) as { n: number };
  return countedSince(ledger, since) + n;
}

/** 「先做」那一轮派活时记进票的来历：那条来话，和他说要做的那句原话。 */
export function pulseSources(ledger: Ledger, inboundIds: string[]): string[] {
  const q = ledger.db.prepare("SELECT inbound_id,src_event_id FROM pulse_runs WHERE inbound_id=? AND kind='do'");
  return inboundIds.flatMap((id) => (q.all(id) as { inbound_id: string; src_event_id: string | null }[]).flatMap((r) => r.src_event_id ? [r.inbound_id, r.src_event_id] : [r.inbound_id]));
}

/** 这条来话那一轮派出去的票，多张取最早一张：前台派活时把那一轮的来话号记进 mandate.src_event_ids。 */
export function ticketOf(ledger: Ledger, inboundId: string): string | null {
  const row = ledger.db.prepare("SELECT t.id FROM tickets t, json_each(t.mandate,'$.src_event_ids') j WHERE j.value=? ORDER BY t.created_at,t.rowid LIMIT 1").get(inboundId) as { id: string } | undefined;
  return row?.id ?? null;
}

function ticketState(ledger: Ledger, id: string): string {
  const t = ledger.db.prepare(`SELECT status,outcome,json_type(mandate,'$.repo') IS 'null' AS plain,${PAUSED_SQL} AS paused FROM tickets t WHERE id=?`).get(id) as { status: string; outcome: string | null; plain: number; paused: number };
  return t.status === 'ended' ? endedLabel(t.outcome, !!t.plain) : liveLabel(t.status, t.paused);
}

/** 从 since 起先做过的，旧的在前；派了票的带上票现在的状态，判「还在跑就不再挑」有据可依。 */
export function doneSince(ledger: Ledger, since: Date): { title: string; at: string; state: string | null }[] {
  return (ledger.db.prepare("SELECT title,at,inbound_id FROM pulse_runs WHERE kind='do' AND at>=? ORDER BY at").all(since.toISOString()) as { title: string; at: string; inbound_id: string | null }[])
    .map((r) => { const t = r.inbound_id ? ticketOf(ledger, r.inbound_id) : null; return { title: r.title, at: r.at, state: t ? ticketState(ledger, t) : null }; });
}

/** 这几张票里「先做」派出去的那几件：标题，和他说要做的那句原话。 */
export function pulseDoOf(ledger: Ledger, ticketIds: string[]): { title: string; said: string; saidAt: string }[] {
  const q = ledger.db.prepare(`SELECT DISTINCT p.id,p.title,i.body AS said,i.created_at AS saidAt FROM tickets t, json_each(t.mandate,'$.src_event_ids') j
    JOIN pulse_runs p ON p.inbound_id=j.value AND p.kind='do' JOIN inbound i ON i.id=p.src_event_id WHERE t.id=?`);
  const seen = new Map<number, { title: string; said: string; saidAt: string }>();
  for (const id of ticketIds) for (const r of q.all(id) as { id: number; title: string; said: string; saidAt: string }[]) seen.set(r.id, { title: r.title, said: r.said, saidAt: r.saidAt });
  return [...seen.values()];
}

/** 「做完由元自己说」那一轮的附加说明：结果所属的票里有「先做」派出去的，提醒元头一句说清这是他先做的。工人汇报和专岗交回都带。 */
export function doneNote(ledger: Ledger, ticketIds: string[], timezone: string): string | null {
  const lines = pulseDoOf(ledger, ticketIds).map((p) =>
    `「${p.title}」是你没等他点、自己先做的：他 ${stamp(p.saidAt, timezone)} 说过「${oneLine(p.said).slice(0, 120)}」。头一句说清这是你先做的，再说结论；没做、没验的说清；最后只留一件要他定的，没有就不问；几个答案说得完就在问句下面单独一行写两三个，像「[[查机票和签证]] [[先放着]]」。`);
  return lines.length ? lines.join('\n') : null;
}

/**
 * 这条来话先压着不说：工人的汇报、先做了的选择或专岗交回的话，说的票全是「先做」派出去的，而且主人多半在睡（夜里、近 30 分钟没说话），
 * 或者主线有定时来话排着、一刻钟内要到（晨报先说）。有一张不是先做的票就不压。
 */
export function heldReport(ledger: Ledger, inboundId: string, now: Date, timezone: string): boolean {
  const db = ledger.db;
  const { n, pulsed } = db.prepare(`WITH r AS (SELECT f.ticket_id FROM report_batches b, json_each(b.fact_ids) j JOIN report_facts f ON f.id=j.value WHERE b.inbound_id=@id
      UNION SELECT ticket_id FROM inbound WHERE id=@id AND (source='bot' OR id LIKE 'choice:%'))
    SELECT COUNT(*) AS n, COUNT(CASE WHEN EXISTS (SELECT 1 FROM tickets t, json_each(t.mandate,'$.src_event_ids') j JOIN pulse_runs p ON p.inbound_id=j.value AND p.kind='do' WHERE t.id=r.ticket_id) THEN 1 END) AS pulsed
    FROM r`).get({ id: inboundId }) as { n: number; pulsed: number };
  if (!n || pulsed < n) return false;
  const asleep = night(now, timezone) && !db.prepare("SELECT 1 FROM inbound WHERE source='chat' AND julianday(created_at)>=julianday(?)").get(new Date(now.getTime() - AWAKE_MS).toISOString());
  // 失败了的定时轮等新输入才重试，不能让它把汇报一直压着。
  const queued = db.prepare(`SELECT 1 FROM inbound i LEFT JOIN turns t ON t.id=i.turn_id
    WHERE i.source='schedule' AND i.processed=0 AND i.conv IS NULL AND (t.status IS NULL OR t.status='running')`).get();
  // 08:00 放出来、08:05 晨报：等它先说，别五分钟里来两条。
  const soon = db.prepare('SELECT 1 FROM schedules WHERE enabled=1 AND deleted_at IS NULL AND conv IS NULL AND next_at>? AND next_at<=?')
    .get(now.toISOString(), new Date(now.getTime() + SOON_MS).toISOString());
  return asleep || !!queued || !!soon;
}

/** 这几条来话起的那一轮结束了：填上轮号和结果；失败的会重试，以最后一轮为准。whose 是收谁的行，元和专岗各收各的。返回收了几行，没有就不用告诉看板。 */
export function endPulse(ledger: Ledger, whose: 'yuan' | 'bot', inboundIds: string[], turnId: string, outcome: PulseOutcome): number {
  const q = ledger.db.prepare(`UPDATE pulse_runs SET turn_id=?, outcome=? WHERE inbound_id=? AND (outcome IS NULL OR outcome='failed') AND bot_id IS ${whose === 'bot' ? 'NOT NULL' : 'NULL'}`);
  let n = 0;
  for (const id of inboundIds) n += q.run(turnId, outcome, id).changes;
  return n;
}

export function pulseView(ledger: Ledger, timezone: string, now: Date): PulseView {
  const runs = (ledger.db.prepare("SELECT id,at,kind,title,outcome,inbound_id FROM pulse_runs WHERE kind IN ('do','watch') ORDER BY at DESC,id DESC LIMIT ?").all(RUNS) as Omit<PulseRunView, 'ticket_id'>[])
    .map((r) => ({ ...r, ticket_id: r.kind === 'do' && r.inbound_id ? ticketOf(ledger, r.inbound_id) : null }));
  return { enabled: getSetting(ledger, 'pulse') !== false, today: countedSince(ledger, localMidnight(now, timezone)), max: DAY_MAX, last_at: lastPulseAt(ledger), runs };
}

/** 这条来话是不是专岗的回头看起的。 */
export const isFollow = (db: Database.Database, inboundId: string): boolean => db.prepare("SELECT 1 FROM pulse_runs WHERE inbound_id=? AND kind='follow'").get(inboundId) !== undefined;

/** 专岗配置页上那一块；开关在 bots 表里。 */
export function botPulse(db: Database.Database, botId: string): Omit<BotPulseView, 'enabled'> {
  const last = db.prepare('SELECT MAX(at) AS at FROM pulse_runs WHERE bot_id=?').get(botId) as { at: string | null };
  const runs = db.prepare("SELECT id,at,kind,title,outcome,inbound_id,NULL AS ticket_id FROM pulse_runs WHERE bot_id=? AND kind='follow' ORDER BY at DESC,id DESC LIMIT ?").all(botId, RUNS) as PulseRunView[];
  return { last_at: last.at, runs };
}

/** 从 since 起回头看说了话、主人还没在它对话（和旁聊）里回的：在岗专岗的名字和那件事，先说的在前。 */
export function unansweredFollows(db: Database.Database, since: Date): { name: string; title: string }[] {
  return db.prepare(`SELECT b.name,p.title FROM pulse_runs p JOIN bots b ON b.id=p.bot_id AND b.status='live' JOIN conversations c ON c.bot_id=b.id AND c.kind='bot'
    WHERE p.kind='follow' AND p.outcome='sent' AND p.at>=? AND NOT EXISTS (SELECT 1 FROM inbound i WHERE i.source='chat' AND julianday(i.created_at)>julianday(p.at)
      AND (i.conv=c.id OR i.conv IN (SELECT id FROM conversations WHERE kind='side' AND parent_id=c.id))) ORDER BY p.at,p.id`).all(since.toISOString()) as { name: string; title: string }[];
}
