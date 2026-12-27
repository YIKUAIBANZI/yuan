// 专岗提议的定时：它提一条，主人在卡上点添加、先跑一次、不用。点了添加才变成 schedules 里的一行。
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { CoreEvent, RoutineProposal, RoutineState, UserMessage } from '@yuan/shared';
import type { ToolFactory } from '../agent/types.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import type { Scheduler } from '../scheduler/scheduler.ts';
import { createSchedule, findByName } from '../scheduler/store.ts';
import { clock, monthDay, nextAt } from '../scheduler/timing.ts';
import type { BotError } from './service.ts';
import { getBot, type Bot } from './store.ts';

type Row = RoutineProposal & { bot_id: string; state: RoutineState['state']; schedule_id: string | null; trial_inbound_id: string | null };

/** 全部提议，按提的先后。 */
export function routineStates(db: Database.Database): RoutineState[] {
  return (db.prepare('SELECT * FROM bot_routines ORDER BY created_at, rowid').all() as Row[])
    .map((r) => ({ id: r.id, state: r.state, ...(r.schedule_id !== null && { schedule_id: r.schedule_id }), ...(r.trial_inbound_id !== null && { tried: true as const }) }));
}
/** 岗位块里列的：还会响的定时、提了还没定的、主人说过不用的（最近 10 个）。 */
export function routineNames(db: Database.Database, bot: Pick<Bot, 'id' | 'conv'>): { live: string[]; open: string[]; declined: string[] } {
  const names = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as { name: string }[]).map((r) => r.name);
  return {
    live: names("SELECT name FROM schedules WHERE conv=? AND deleted_at IS NULL AND (kind='cron' OR enabled=1) ORDER BY created_at, rowid", bot.conv),
    open: names("SELECT name FROM bot_routines WHERE bot_id=? AND state='open'", bot.id),
    declined: names("SELECT name FROM bot_routines WHERE bot_id=? AND state='declined' GROUP BY name ORDER BY max(settled_at) DESC, max(rowid) DESC LIMIT 10", bot.id),
  };
}
/** 用 schedule 工具建了和没定的提议同名的一条：那条提议算加上了。返回有没有这么一条。 */
export function settleByName(db: Database.Database, conv: string, name: string, scheduleId: string, now: Date): boolean {
  return db.prepare("UPDATE bot_routines SET state='added', schedule_id=?, settled_at=? WHERE state='open' AND name=? AND bot_id=(SELECT bot_id FROM conversations WHERE id=?)")
    .run(scheduleId, now.toISOString(), name, conv).changes > 0;
}
/** 这条来话是不是主人点「先跑一次」放的。 */
export const isTrial = (db: Database.Database, inboundId: string): boolean => db.prepare('SELECT 1 FROM bot_routines WHERE trial_inbound_id=?').get(inboundId) !== undefined;
/** 「先跑一次」起的一轮，那条还没定的：回复下面接着挂它的卡。 */
export function triedRoutine(db: Database.Database, inboundIds: string[]): RoutineProposal | undefined {
  return db.prepare("SELECT id, name, cron, prompt FROM bot_routines WHERE state='open' AND trial_inbound_id IN (SELECT value FROM json_each(?))").get(JSON.stringify(inboundIds)) as RoutineProposal | undefined;
}

export type RoutinesDeps = { ledger: Ledger; timezone: string; scheduler: Pick<Scheduler, 'changed'>;
  /** 和到点一样，往它的对话里放一条来话。 */
  accept: (input: { source: 'schedule'; scheduleName: string; text: string; conv: string }) => Pick<UserMessage, 'event_id'>;
  emit: (e: CoreEvent) => void; now?: () => Date };

export class Routines {
  private readonly deps: RoutinesDeps;
  constructor(deps: RoutinesDeps) { this.deps = deps; }
  private now(): Date { return this.deps.now?.() ?? new Date(); }
  private changed(): void { this.deps.emit({ type: 'bots.changed', data: {} }); }
  private get(id: string): Row | undefined { return this.deps.ledger.db.prepare('SELECT * FROM bot_routines WHERE id=?').get(id) as Row | undefined; }
  private next(cron: string): Date | null { return nextAt({ kind: 'cron', cron, at: null }, this.now(), this.deps.timezone); }

  /** 提一条；手上那条没定的让位给它。 */
  propose(botId: string, input: Omit<RoutineProposal, 'id'>): (RoutineProposal & { next: string }) | { error: string } {
    const { ledger, timezone } = this.deps;
    const { db } = ledger;
    const { name, prompt } = input;
    const cron = input.cron.split(/\s+/).join(' ');
    // croner 还认 6 段、@daily 和一个日子；卡上只画得出 5 段的。
    let next: Date | null = null;
    if (cron.split(' ').length === 5) try { next = this.next(cron); } catch { /* 写坏了和永远不会到的一样回。 */ }
    if (!next) return { error: `cron 写得不对：${input.cron}` };
    if (findByName(ledger, name)) return { error: `已经有叫「${name}」的日程了。` };
    if (db.prepare("SELECT 1 FROM bot_routines WHERE bot_id=? AND state='declined' AND name=?").get(botId, name)) return { error: `主人说过不用「${name}」。` };
    const id = newId('rtn'); const at = this.now().toISOString();
    db.transaction(() => {
      db.prepare("UPDATE bot_routines SET state='replaced', settled_at=? WHERE bot_id=? AND state='open'").run(at, botId);
      db.prepare('INSERT INTO bot_routines (id,bot_id,name,cron,prompt,created_at) VALUES (?,?,?,?,?,?)').run(id, botId, name, cron, prompt, at);
    })();
    this.changed();
    return { id, name, cron, prompt, next: `${monthDay(next, timezone)} ${clock(next, timezone)}` };
  }

  /** 主人点了「添加」。加过的回原来那条：卡上连点两下、或主人先说了「加上」。 */
  add(id: string): { schedule_id: string } | BotError {
    const { ledger, scheduler } = this.deps;
    const { db } = ledger;
    const r = this.get(id);
    if (!r) return { error: '没有这条提议', status: 404 };
    if (r.state === 'added') return { schedule_id: r.schedule_id as string };
    const bot = this.pending(r);
    if ('error' in bot) return bot;
    if (findByName(ledger, r.name)) return { error: `已经有叫「${r.name}」的日程了`, status: 409 };
    const now = this.now();
    const s = db.transaction(() => {
      const made = createSchedule(ledger, { name: r.name, kind: 'cron', cron: r.cron, at: null, prompt: r.prompt, next_at: this.next(r.cron)?.toISOString() ?? null, conv: bot.conv }, now);
      db.prepare("UPDATE bot_routines SET state='added', schedule_id=?, settled_at=? WHERE id=?").run(made.id, now.toISOString(), id);
      return made;
    })();
    scheduler.changed(s.id);
    this.changed();
    return { schedule_id: s.id };
  }

  /** 主人点了「先跑一次」：照卡上那段话在它的对话里跑一轮，只有一次。 */
  try(id: string): BotError | undefined {
    const r = this.get(id);
    if (!r) return { error: '没有这条提议', status: 404 };
    const bot = this.pending(r);
    if ('error' in bot) return bot;
    if (r.trial_inbound_id !== null) return { error: '已经先跑过一次了', status: 409 };
    const { event_id } = this.deps.accept({ source: 'schedule', scheduleName: r.name, text: r.prompt, conv: bot.conv });
    this.deps.ledger.db.prepare('UPDATE bot_routines SET trial_inbound_id=? WHERE id=?').run(event_id, id);
    this.changed();
    return undefined;
  }

  /** 主人点了「不用」：行留着，同名的不再提。 */
  reject(id: string): BotError | undefined {
    const r = this.get(id);
    if (!r) return { error: '没有这条提议', status: 404 };
    if (r.state === 'declined') return undefined;
    if (r.state !== 'open') return { error: r.state === 'added' ? `「${r.name}」已经加上了` : `「${r.name}」已经换成新的一条了`, status: 409 };
    this.deps.ledger.db.prepare("UPDATE bot_routines SET state='declined', settled_at=? WHERE id=?").run(this.now().toISOString(), id);
    this.changed();
    return undefined;
  }

  /** 还没定、专岗也在岗的，回那个专岗。 */
  private pending(r: Row): Bot | BotError {
    if (r.state !== 'open') return { error: r.state === 'declined' ? `你说过不用「${r.name}」` : `「${r.name}」已经换成新的一条了`, status: 409 };
    const bot = getBot(this.deps.ledger.db, r.bot_id) as Bot;
    return bot.status === 'live' ? bot : { error: `「${bot.name}」已经归档了`, status: 409 };
  }
}

const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
const args = z.strictObject({ name: z.string().trim().min(1).max(20), cron: z.string().trim().min(1), prompt: z.string().trim().min(1).max(200) });

export const routineTools = (routines: Routines): ToolFactory => (env) => env.bot ? [{
  name: 'propose_routine', label: '提议定时',
  description: [
    '给自己提议一条定时，主人点了才建。三种时候用：主人认可了你做的一件、这活以后还会要；同一类活他找你到了第三次、还没有对应的定时；刚到岗、岗位说明里写明了什么时候做。一次一条，再提一条会换掉没定的那条。主人亲口说了什么时候做的，用 schedule 直接建。',
    '参数：name 名字，20 字以内；cron 5 段，按主人所在时区；prompt 到点时对你自己说的话，200 字以内，写全做什么、交什么、交到哪。主人在卡上看得到这段全文，点了「添加」就照它做。',
    '调了以后卡跟在你这句话下面。回话里说一句为什么提，不复述卡上的内容，不说已经建好了。',
  ].join('\n'),
  parameters: { type: 'object', properties: { name: { type: 'string' }, cron: { type: 'string' }, prompt: { type: 'string' } }, required: ['name', 'cron', 'prompt'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = args.safeParse(raw);
    if (!p.success) return say('没提成：要 name、cron、prompt，都不能空；name 20 字以内，prompt 200 字以内。');
    const r = routines.propose((env.bot as { id: string }).id, p.data);
    if ('error' in r) return say(`没提成：${r.error}`);
    const { next, ...proposal } = r;
    env.proposedRoutine?.(proposal);
    return say(`提了「${r.name}」，建了的话下次是 ${next}。卡会跟在你这句话下面，主人点了才建。`);
  },
}] : [];
