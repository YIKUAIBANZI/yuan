import { Cron } from 'croner';
import { z } from 'zod';
import type { Schedule } from '@yuan/shared';
import { settleByName } from '../../bots/routines.ts';
import { botOfConv, liveBots } from '../../bots/store.ts';
import type { Config } from '../../config.ts';
import type { Ledger } from '../../ledger/db.ts';
import type { Scheduler } from '../../scheduler/scheduler.ts';
import { createSchedule, deleteSchedule, findByName, listSchedules } from '../../scheduler/store.ts';
import { clock, monthDay, nextAt, parseAt } from '../../scheduler/timing.ts';
import type { ToolFactory } from '../types.ts';

const nonempty = z.string().trim().min(1);
const args = z.strictObject({ purpose:z.enum(['reminder','task']).optional(), action: z.enum(['create', 'list', 'delete']), name: nonempty.optional(), cron: nonempty.optional(), at: nonempty.optional(), prompt: nonempty.optional(), bot: nonempty.optional() });
const DESCRIPTION = '主人明确要求定时执行时用。主线一次性通知用 jot 的 remind，不要两边都建。周期提醒给 purpose=reminder，内容作数据。日期本身不授权提醒。create：name 和 prompt 必填，cron（5 或 6 段）和 at（YYYY-MM-DD HH:mm，按主人所在时区；先用 date 确认今天是几号）二选一，prompt 写到点时你要对自己说的话。list：看现有日程。delete：按 name 删。';
// 元那几轮多一个 bot：替专岗建，到点在它那条对话里起。bot 那几轮不给这个参数。
const FOR_BOT = '主人要某个专岗定时做事时，create 再给 bot（专岗的名字）：到点由它在它那条对话里做，结果署它的名字发给主人。list 里专岗的那几条名字前用 [名字] 标着。';
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

export const scheduleTools = (deps: { ledger: Ledger; config: Pick<Config, 'timezone'>; scheduler: Pick<Scheduler, 'changed'>;
  /** 建的这条正是专岗提议过、还没定的：它的卡要跟着变。 */
  botsChanged?: () => void }): ToolFactory => (env) => {
  const tz = deps.config.timezone;
  const { db } = deps.ledger;
  const when = (d: Date) => `${monthDay(d, tz)} ${clock(d, tz)}`;
  // bot 那几轮只看得见、删得了它自己那条对话的日程；元那几轮看全部。
  const mine = env.bot?.conv;
  const visible = (s: Schedule) => mine === undefined || s.conv === mine;
  const owner = (s: Schedule) => {
    if (s.conv === null || mine !== undefined) return '';
    const b = botOfConv(db, s.conv);
    return b ? `[${b.name}${b.status === 'live' ? '' : '，已退役，不会响'}] ` : '';
  };
  const props = Object.fromEntries(['name', 'cron', 'at', 'prompt', 'purpose', ...(mine === undefined ? ['bot'] : [])].map((k) => [k, { type: 'string' }]));
  const parse = mine === undefined ? args : args.omit({ bot: true });
  return [{
    name: 'schedule', label: '日程',
    description: mine === undefined ? `${DESCRIPTION}\n${FOR_BOT}` : DESCRIPTION,
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['create', 'list', 'delete'] }, ...props }, required: ['action'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = parse.safeParse(raw);
      if (!p.success) return say('参数不对：action 必须是 create、list 或 delete，其余都是非空文字。');
      const a: z.infer<typeof args> = p.data;
      if (a.action === 'list') {
        const all = listSchedules(deps.ledger).filter(visible);
        if (!all.length) return say('现在没有日程。');
        return say(all.map((s) => `${owner(s)}${s.name} · ${s.kind === 'cron' ? s.cron : `${when(new Date(s.at as string))} 一次`} · ${s.enabled ? '开' : '关'} · 下次 ${s.next_at ? when(new Date(s.next_at)) : '无'}`).join('\n'));
      }
      if (!a.name) return say('缺 name。');
      if (a.action === 'delete') {
        const s = findByName(deps.ledger, a.name);
        if (!s || !visible(s)) return say(`没有叫 ${a.name} 的日程。`);
        deleteSchedule(deps.ledger, s.id, new Date());
        deps.scheduler.changed(s.id);
        return say(`删掉了：${a.name}。`);
      }
      if (!a.prompt) return say('缺 prompt。');
      if (!a.cron === !a.at) return say('cron 和 at 要给一个，不能都给也不能都不给。');
      const target = a.bot === undefined ? undefined : liveBots(db).find((b) => b.name === a.bot);
      if (a.bot !== undefined && !target) return say(`没有叫 ${a.bot} 的专岗。`);
      if (findByName(deps.ledger, a.name)) return say(`已经有叫 ${a.name} 的日程了。`);
      const now = new Date();
      let at: Date | null = null;
      if (a.at) {
        at = parseAt(a.at, tz);
        if (!at) return say('at 的写法不对，要 YYYY-MM-DD HH:mm 或带时区的 ISO。');
      } else {
        // 在这里试一次，坏 cron 变成一句话而不是抛出去。
        try { new Cron(a.cron as string, { timezone: tz }); } catch { return say(`cron 写得不对：${a.cron}`); }
      }
      const kind = at ? 'once' : 'cron';
      const next = nextAt({ kind, cron: a.cron ?? null, at: at?.toISOString() ?? null }, now, tz);
      if (!next) return say('这个时间已经过了。');
      if (a.purpose==='reminder' && at && !mine && !target) return say('一次提醒请用 jot 的 remind；关联待办请用 update。');
      const { name, prompt } = a;
      const conv = mine ?? target?.conv ?? null;
      let settled = false;
      const s = db.transaction(()=>{
        const schedule = createSchedule(deps.ledger, { name, kind, cron: a.cron ?? null, at: at?.toISOString() ?? null, prompt, next_at: next.toISOString(), conv }, now);
        settled = conv !== null && settleByName(db, conv, name, schedule.id, now);
        if(a.purpose==='reminder') db.prepare("UPDATE schedules SET purpose='reminder',src_event_ids=? WHERE id=?").run(JSON.stringify(env.chatIds ?? []),schedule.id);
        return schedule;
      })();
      deps.scheduler.changed(s.id);
      if (settled) deps.botsChanged?.();
      const of = target ? `，归「${target.name}」` : '';
      return say(kind === 'once' ? `建好了：${a.name}${of}，${when(next)} 提醒。` : `建好了：${a.name}${of}，按 ${a.cron} 重复，下次 ${when(next)}。`);
    },
  }];
};
