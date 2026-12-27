import { z } from 'zod';
import { ACTIVITY_SOURCES, ACTIVITY_WORDS, MAIN_CONV } from '@yuan/shared';
import type { ActivityDetail, CoreEvent } from '@yuan/shared';
import { markReviewed } from '../../activities/note.ts';
import { clip, clipMiddle } from '../../activities/text.ts';
import { activityDetail, activityOf, findActivities, markedActivities, ownerOf, reviewedAt } from '../../activities/view.ts';
import { liveBots, type Bot } from '../../bots/store.ts';
import type { Ledger } from '../../ledger/db.ts';
import { dataBlock } from '../data.ts';
import { localWhen } from '../prompt.ts';
import type { YuanTool } from '../types.ts';

const LIST = 30;
// 一件的轨迹最多给大脑这么多字：步骤平分，步骤太多的留头上几步和后面那些。
const TRACK_CHARS = 24_000;
const HEAD_STEPS = 20;
const TAIL_STEPS = 60;

const args = z.strictObject({ which: z.enum(['marked', 'failed', 'all']), bot: z.string().trim().min(1).optional(), id: z.string().trim().min(1).optional() });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });

/** 看做过的事和每一步怎么走的，只读。元看得到自己和每个 bot 的，bot 只看得到自己的。 */
export function activityTools(deps: { ledger: Ledger; timezone: string; bot?: Bot; now: () => Date; emit: (event: CoreEvent) => void }): YuanTool[] {
  const { ledger, bot } = deps;
  const when = (at: string) => localWhen(new Date(at), deps.timezone);
  const track = (a: ActivityDetail) => {
    const steps = a.rounds.flatMap((r) => r.steps);
    const kept = new Set(steps.length <= HEAD_STEPS + TAIL_STEPS ? steps : [...steps.slice(0, HEAD_STEPS), ...steps.slice(-TAIL_STEPS)]);
    const each = Math.floor(TRACK_CHARS / Math.max(kept.size, 1));
    return { id: a.id, state: ACTIVITY_WORDS[a.state], title: a.title, result: a.result, rating: a.rating, note: a.note, tasks: a.tasks, role: a.role,
      ...(kept.size < steps.length && { steps_omitted: steps.length - kept.size }),
      rounds: a.rounds.map((r) => ({ from: ACTIVITY_SOURCES[r.source], at: when(r.started_at), said: r.said && clip(r.said, 1000), model: r.model, files: r.files.map((f) => f.name),
        steps: r.steps.filter((s) => kept.has(s)).map((s) => ({ do: clip(`${s.verb} ${s.title}`.trim(), 120), ok: s.status === 'done', detail: clipMiddle(s.detail, each) })) })) };
  };
  return [{
    name: 'read_activity', label: '看活动',
    description: [
      `看${bot ? '你自己' : '你自己或某个专岗'}做过的事，只读：每件要办什么、成了什么样、走到哪了，主人给没给 👎、写没写「哪里不对」（note）。`,
      `参数：which 看哪些，marked 是主人标过的（👎 或写了话），failed 是没做成的，all 是全部，新的在前，最多 ${LIST} 件；${bot ? '' : 'bot 专岗的名字，不给就是看你自己的；'}id 看某一件的完整轨迹：每一步的参数和结果、当时的岗位说明是第几版，给了它就不看 which。`,
      '主人叫你复盘时这么做：先用 marked 列出来，marked_at 晚于 last_review 的是上次复盘以后新标的，先看这些；逐件用 id 看轨迹，对着他写的话找到是哪一步开始不对的，不要只看标题猜。看完再按原因归类、数件数，说最多的三类，每类举一件、给一处改法（改岗位说明的哪一句、加一条什么技能、换什么工具）。岗位说明和技能要等主人点头才改。',
    ].join('\n'),
    parameters: { type: 'object', properties: { which: { type: 'string', enum: ['marked', 'failed', 'all'] }, ...(!bot && { bot: { type: 'string' } }), id: { type: 'string' } }, required: ['which'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = args.parse(raw);
      const target = bot ?? (p.bot === undefined ? undefined : liveBots(ledger.db).find((b) => b.name === p.bot));
      if (p.bot !== undefined && !target) return say(`没有叫 ${p.bot} 的专岗。`);
      if (p.id !== undefined) {
        const a = activityOf(ledger, p.id);
        const detail = a && (!bot || ownerOf(ledger, a) === bot.conv) ? activityDetail(ledger, p.id) : undefined;
        return detail ? result(track(detail)) : say(`没有这件事：${p.id}`);
      }
      const conv = target?.conv ?? MAIN_CONV;
      const reviewed = reviewedAt(ledger, conv);
      const found = p.which === 'marked' ? markedActivities(ledger, conv).slice(0, LIST) : findActivities(ledger, conv, LIST, (a) => p.which === 'all' || a.item.state === 'failed');
      if (p.which === 'marked') {
        markReviewed(ledger, conv, deps.now().toISOString());
        deps.emit({ type: 'activities.changed', data: { conv } });
      }
      if (!found.length) return say(p.which === 'marked' ? '主人还没标过哪件。' : p.which === 'failed' ? '没有没做成的。' : '还没做过事。');
      return result({ ...(p.which === 'marked' && { last_review: reviewed && when(reviewed) }),
        items: found.map(({ item, markedAt }) => ({ id: item.id, state: ACTIVITY_WORDS[item.state], from: ACTIVITY_SOURCES[item.source], title: item.title, result: item.result, at: when(item.at),
          ...(item.rating && { rating: item.rating === 'reject' ? '👎' : '👍' }), ...(item.note !== null && { note: item.note }), ...(p.which === 'marked' && markedAt && { marked_at: when(markedAt) }) })) });
    },
  }];
}
