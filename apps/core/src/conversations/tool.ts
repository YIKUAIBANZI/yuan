// 元应主人的话在这一轮所在的那条对话（主线或 bot 的对话）下面开一条旁聊。
import { MAIN_CONV } from '@yuan/shared';
import { z } from 'zod';
import type { ToolFactory } from '../agent/types.ts';
import type { Conversations } from './service.ts';

const args = z.strictObject({ title: z.string().trim().min(1).max(20), about: z.string().trim().min(1).max(500) });
const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

// 旁聊只有一层：这一轮本身在旁聊里（主线下的，或 bot 下的）就不给。
export const sideTools = (convs: Conversations): ToolFactory => (env) => env.turn.conv !== undefined && env.turn.conv !== env.bot?.conv ? [] : [{
  name: 'open_side', label: '开旁聊',
  description: [
    '在当前这条对话下面另开一条旁聊，主人在那边专心说一件事，说的不进这边。',
    '只在主人这一句话里亲口要另开一条聊时才调；主人没说，不要自己开。',
    '参数：title 这条旁聊的名字，20 字以内，你来起；about 主人要在那边说的那件事，一两句，500 字以内。',
    '开好后你在那边不先开口，等主人过去说。',
  ].join('\n'),
  parameters: { type: 'object', properties: { title: { type: 'string' }, about: { type: 'string' } }, required: ['title', 'about'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = args.safeParse(raw);
    if (!p.success) throw new Error('要 title 和 about：title 不超过 20 字，about 不超过 500 字。');
    const conv = convs.openSide(env.turn.conv ?? MAIN_CONV, p.data.title, p.data.about);
    if (conv === undefined) return say('没开成：这条对话刚刚被收起了。');
    env.openedSide?.({ conv, title: p.data.title });
    const far = env.turn.via === 'web' ? '' : '主人这句不是在看板上说的：旁聊在看板里，回话里让他去看板上接着说。';
    return say(`开好了「${p.data.title}」。看板会自己带主人过去，回话里说一句就行，不用贴链接。${far}`);
  },
}];
