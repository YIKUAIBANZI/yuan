// 主人一句话开关专岗每天的回头看：元那几轮按名字，bot 那几轮是它自己的。和它资料里那个开关是同一个。
import { z } from 'zod';
import type { ToolFactory } from '../agent/types.ts';
import type { Bots } from './service.ts';
import { named } from './store.ts';

const selfArgs = z.strictObject({ on: z.boolean() });
const yuanArgs = z.strictObject({ bot: z.string(), on: z.boolean() });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

function turn(bots: Bots, id: string, who: string, on: boolean) {
  const r = bots.patch(id, { pulse: on });
  if ('error' in r) throw new Error(r.error);
  return say(on ? `开了：${who}每天会自己回头看一眼，有话才说。` : `关了：${who}不再自己回头看。建好的定时照常跑。`);
}

export const botPulseTools = (bots: Bots): ToolFactory => (env) => {
  const self = env.bot;
  if (self) return [{
    name: 'set_bot_pulse', label: '开关专岗的主动',
    description: '开关你自己每天的回头看（看一眼主人找你做的事完没完、接着推什么）：主人说「别主动找我」「别老来问」就填 on=false，说恢复就填 true。只管这一样，你的定时要用 schedule 改；元自己的主动不归你管。',
    parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = selfArgs.safeParse(raw);
      if (!p.success) throw new Error('要 on，填 true 或 false。');
      return turn(bots, self.id, '你', p.data.on);
    },
  }];

  if (!bots.list().bots.length) return [];
  return [{
    name: 'set_bot_pulse', label: '开关专岗的主动',
    description: '开关某个专岗（bot）每天的回头看（它自己看一眼主人找它做的事完没完、接着推什么，在它的对话里说）：主人说「让视频运营别主动找我」就填 on=false，说恢复就填 true。bot 是专岗的名字。'
      + '和 change_setting 的 pulse 不是一回事：那个是你自己每小时的先做和看到就说，主人没点名专岗、只说你别主动的用那个。专岗的定时也不归这里管，用 schedule 改。',
    parameters: { type: 'object', properties: { bot: { type: 'string' }, on: { type: 'boolean' } }, required: ['bot', 'on'], additionalProperties: false },
    execute: async (_id, raw) => {
      const p = yuanArgs.safeParse(raw);
      if (!p.success) throw new Error('要 bot（专岗的名字）和 on（true 或 false）。');
      const all = bots.list().bots;
      const bot = named(all, p.data.bot.trim());
      if (!bot) throw new Error(`没有叫「${p.data.bot}」的专岗。现有的：${all.map((b) => b.name).join('、')}`);
      return turn(bots, bot.id, `「${bot.name}」`, p.data.on);
    },
  }];
};
