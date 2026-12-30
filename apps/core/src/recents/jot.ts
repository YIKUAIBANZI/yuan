import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import { clock, localDate, parseAt } from '../scheduler/timing.ts';
import { fingerprint, notifications, notify } from './notifications.ts';
import type { Recent } from './store.ts';
import { addRecent, cancelNotifications, closeRecent, KEEP_DAYS_MAX, liveRecent, reviveNotifications, updateRecent } from './store.ts';

// jot 的参数和落库：前台的 jot 工具和回完话后的补记共用一套。

export const CLOSE_HOW = ['done', 'dropped'] as const;
const realDay = (s: string) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDay);
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const line = z.string().trim().min(1);
const id = z.string().trim().min(1);
const keepDays = z.number().int().min(1).max(KEEP_DAYS_MAX);
// update 里给空字符串是清掉这一项。
const clear = <T extends z.ZodType>(t: T) => z.union([z.literal(''), t]).transform((v) => v === '' ? null : v as z.output<T>).optional();

// 看板那一页打开时看到的值：和现在的对不上，说明别处改过，不盖。
const seen = z.strictObject({ text: z.string(), goal: z.string().nullable(), topic: z.string().nullable(), due_on: z.string().nullable(), notify_at: z.string().nullable() }).partial();

/** remind_at 按主人时区换成时刻；2 月 31 号这种在这里就拦下。 */
export function jotSchema(timezone: string) {
  const when = z.string().regex(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/).refine((s) => realDay(s.slice(0, 10)))
    .transform(s => {
      const date = parseAt(s, timezone);
      return date && localDate(date,timezone)+' '+clock(date,timezone)===s ? date : null;
    }).pipe(z.date());
  const kind = z.enum(['context','idea','todo']).optional();
  return z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('add'), text: line, kind, goal: line.optional(), due_on: day.optional(), notify_at: when.optional(), topic: line.optional(), date: day.optional(), time: hm.optional(), until: day.optional(), remind_at: when.optional(),
      keep_days: keepDays.optional(), from: z.enum(['calendar', 'mail', 'web']).optional() }),
    z.strictObject({ op: z.literal('update'), id, kind, goal: line.optional(), due_on: clear(day), review_on: clear(day), paused: z.boolean().optional(), notify_at: clear(when), text: line.optional(), topic: clear(line), date: clear(day), time: clear(hm), until: clear(day), remind_at: clear(when), keep_days: keepDays.optional(), was: seen.optional() }),
    z.strictObject({ op: z.literal('remind'), text: line, notify_at: when, id: id.optional() }),
    z.strictObject({ op: z.literal('cancel'), id }),
    z.strictObject({ op: z.literal('reschedule'), id, notify_at: when }),
    z.strictObject({ op: z.literal('archive'), id }),
    z.strictObject({ op: z.literal('restore'), id, undo: z.boolean().optional() }),
    z.strictObject({ op: z.literal('asked'), id }),
    z.strictObject({ op: z.literal('close'), id, how: z.enum(CLOSE_HOW) }),
    z.strictObject({ op: z.literal('list'), kind, query: line.optional(), history: z.boolean().optional() }),
  ]);
}
export type JotArgs = z.output<ReturnType<typeof jotSchema>>;
export type JotWrite = Exclude<JotArgs, { op: 'list' | 'asked' }>;

export const notFound = (rid: string) => `没有这条 ${rid}：可能写错了，或者已经办完、过期了。`;

export const CONFLICT = '这条内容已在别处更新';
function changedSince(ledger: Ledger, old: Recent, was: z.output<typeof seen>): boolean {
  const now = { text: old.text, goal: old.goal, topic: old.topic, due_on: old.due_on,
    notify_at: notifications(ledger).find((n) => n.recent_id === old.id && n.state === '待触发')?.at ?? null };
  return (Object.keys(was) as (keyof typeof now)[]).some((k) => was[k] !== undefined && was[k] !== now[k]);
}

/** 改完以后的日子说得通吗；说不通回一句给模型的话。 */
function datesWrong(date: string | null, time: string | null, until: string | null): string | null {
  if ((time || until) && !date) return '给了 time 或 until 就得有 date。';
  if (date && until && until < date) return 'until 是最后一天，不能早于 date。';
  return null;
}

type Origin = { srcEventIds: string[]; timezone: string; now: Date; manual?: boolean };
type Outcome = { id: string; duplicate?: boolean } | string;
export function applyJot(ledger: Ledger, a: JotWrite, o: Origin): Outcome {
  return ledger.db.transaction(() => write(ledger, a, o))();
}

function write(ledger: Ledger, a: JotWrite, o: Origin): Outcome {
  const { srcEventIds, timezone, now } = o;
  const { db } = ledger;
  const stamp = now.toISOString();
  if (a.op === 'close') return closeRecent(ledger, a.id, a.how, now) ? { id: a.id } : notFound(a.id);
  if (a.op === 'restore') {
    const closed = db.prepare('SELECT updated_at FROM recents WHERE id=?').get(a.id) as { updated_at: string } | undefined;
    // 过了到期时间的近况放回来就转成随记：还当近况，下一拍又会被当过期收走。
    const ok = db.prepare(`UPDATE recents SET kind=CASE WHEN status='expired' OR (kind IN ('context','legacy') AND expires_at<=?) THEN 'idea' ELSE kind END,archived_at=NULL,status='live',updated_at=?,touched_at=?,mentions=0
      WHERE id=? AND (archived_at IS NOT NULL OR status IN ('done','dropped','expired'))`).run(stamp,stamp,stamp,a.id);
    if (ok.changes) cancelNotifications(ledger,a.id,now);
    if (ok.changes && a.undo && closed) reviveNotifications(ledger,a.id,closed.updated_at,now);
    return ok.changes ? {id:a.id} : notFound(a.id);
  }
  if (a.op === 'archive') {
    const ok = db.prepare("UPDATE recents SET archived_at=?,updated_at=? WHERE id=? AND kind='idea' AND status='live'").run(stamp,stamp,a.id);
    return ok.changes ? {id:a.id} : notFound(a.id);
  }
  if (a.op === 'reschedule') {
    if (a.notify_at <= now) return '提醒时间已经过了。';
    const prior = db.prepare(`SELECT prompt,src_event_ids,at FROM schedules WHERE id=? AND recent_id IS NULL
      AND kind='once' AND purpose='reminder' AND enabled=1 AND deleted_at IS NULL`).get(a.id) as {prompt:string;src_event_ids:string;at:string}|undefined;
    if (!prior) return '只能改期未触发的独立提醒。';
    if (prior.at===a.notify_at.toISOString()) return {id:a.id};
    const cancelled=write(ledger,{op:'cancel',id:a.id},o);
    if(typeof cancelled==='string') return cancelled;
    return {id:notify(ledger,prior.prompt,a.notify_at,now,null,JSON.parse(prior.src_event_ids) as string[])};
  }
  if (a.op === 'cancel') {
    const ok = db.prepare(`UPDATE schedules SET deleted_at=?,enabled=0,next_at=NULL,updated_at=?
      WHERE id=? AND purpose='reminder' AND deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM schedule_runs WHERE schedule_id=?)`).run(stamp,stamp,a.id,a.id);
    return ok.changes ? {id:a.id} : '提醒已经触发或取消。';
  }
  if ('remind_at' in a && a.remind_at != null)
    return a.remind_at <= now ? 'remind_at 这个时间已经过了。' : '不再推断 remind_at，明确要求通知才用 notify_at。';
  if (a.notify_at && a.notify_at <= now) return '提醒时间已经过了。';
  if (a.op === 'remind') {
    if (a.id && liveRecent(ledger,a.id)?.kind !== 'todo') return '只能关联开放的待办。';
    return { id: notify(ledger,a.text,a.notify_at,now,a.id ?? null,srcEventIds) };
  }
  const old = a.op === 'update' ? liveRecent(ledger,a.id) : undefined;
  if (a.op === 'update' && (!old || old.archived_at)) return notFound(a.id);
  if (a.op === 'update' && old && a.was && changedSince(ledger, old, a.was)) return CONFLICT;
  const kind = a.kind ?? old?.kind ?? 'context';
  if (kind !== 'todo' && (a.due_on || a.notify_at || (a.op === 'update' && (a.review_on || a.paused)))) return '截止、跟进和关联提醒只用于待办。';
  const wrong = datesWrong(a.date === undefined ? old?.on_date ?? null : a.date, a.time === undefined ? old?.at_time ?? null : a.time, a.until === undefined ? old?.end_date ?? null : a.until);
  if (wrong) return wrong;
  let rid: string;
  if (a.op === 'add') {
    const key = srcEventIds.length ? fingerprint([...srcEventIds].sort(), a.text.normalize('NFKC').replace(/\s/g,''), a.date ?? null) : null;
    const prior = db.prepare('SELECT id FROM recents WHERE capture_key=?').get(key) as {id:string} | undefined;
    if (prior) {
      if (a.notify_at && !db.prepare('SELECT 1 FROM schedules WHERE recent_id=? AND at=? AND deleted_at IS NULL')
          .get(prior.id,a.notify_at.toISOString())) return '同一来源已有记录，未新增提醒，请核对后按 id 修改。';
      return {id:prior.id,duplicate:true};
    }
    const bodies = srcEventIds.flatMap(event => {
      const row = db.prepare("SELECT body FROM inbound WHERE id=? AND source='chat'").get(event) as {body:string} | undefined;
      return row ? [row.body] : [];
    });
    rid = addRecent(ledger,{text:a.text,topic:a.topic,date:a.date,time:a.time,until:a.until,keepDays:a.keep_days,
      source:srcEventIds.length || o.manual ? 'owner' : a.from ?? 'yuan',srcEventIds,timezone,now}).id;
    db.prepare('UPDATE recents SET original=?,capture_key=? WHERE id=?').run(bodies.join('\n') || a.text,key,rid);
  } else {
    rid = a.id;
    db.prepare('UPDATE recents SET original=coalesce(original,text) WHERE id=?').run(rid);
    updateRecent(ledger,{id:rid,text:kind === 'context' ? a.text : undefined,topic:a.topic,date:a.date,time:a.time,until:a.until,keepDays:a.keep_days,srcEventIds,timezone,now});
    const replace = a.notify_at && old?.remind_at !== a.notify_at.toISOString() &&
      !db.prepare('SELECT 1 FROM schedules WHERE recent_id=? AND at=? AND deleted_at IS NULL').get(rid,a.notify_at.toISOString());
    if ((kind !== old?.kind && kind !== 'todo') || a.notify_at === null || a.remind_at === null || replace)
      cancelNotifications(ledger,rid,now);
  }
  const todo = kind === 'todo';
  const goal = a.goal ?? (a.op === 'update' && kind === 'todo' ? a.text : undefined) ?? old?.goal ?? null;
  if (a.op === 'update' && kind === 'idea' && a.text) db.prepare('UPDATE recents SET text=? WHERE id=?').run(a.text,rid);
  const review = a.op === 'update' && a.review_on !== undefined ? a.review_on : old?.review_on ?? null;
  const paused = a.op === 'update' ? a.paused ?? (a.review_on !== undefined ? false : old?.paused) : false;
  const due = a.due_on === undefined ? old?.due_on ?? null : a.due_on;
  db.prepare('UPDATE recents SET kind=?,goal=?,due_on=?,review_on=?,paused=?,mentions=0 WHERE id=?')
    .run(kind,goal,todo ? due : null,todo && !paused ? review : null,todo && paused ? 1 : 0,rid);
  // 单改铃声时间不算本人更新了进度，不能把七天跟进期重新开始。
  if (a.op==='update' && old && !a.kind && !a.goal && !a.text && a.due_on===undefined && a.review_on===undefined && a.paused===undefined)
    db.prepare('UPDATE recents SET touched_at=?,mentions=? WHERE id=?').run(old.touched_at,old.mentions,rid);
  // 提醒念的是设的时候那句目标，目标改了跟着改；单独起过名的提醒不动。
  const title = goal ?? old?.text;
  if (old && todo && title !== (old.goal ?? old.text))
    db.prepare("UPDATE schedules SET name=?,prompt=? WHERE recent_id=? AND purpose='reminder' AND enabled=1 AND deleted_at IS NULL AND prompt=?").run(title,title,rid,old.goal ?? old.text);
  if (a.notify_at) notify(ledger,goal ?? old?.text ?? a.text as string,a.notify_at,now,rid,srcEventIds);
  return { id:rid };
}
