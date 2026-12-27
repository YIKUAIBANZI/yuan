// 元在聊天里替主人认、划、改读来的条目，或再读一次。认和改要他这一轮亲口说过的话当出处。
import { z } from 'zod';
import type { Intro } from '../../intro/run.ts';
import { dataBlock } from '../data.ts';
import type { ToolFactory } from '../types.ts';

const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });
const result = (details: unknown) => ({ content: [{ type: 'text' as const, text: dataBlock('tool_result', JSON.stringify(details)) }], details });
const LOCAL = ['claude', 'codex', 'rules', 'notes'] as const;
const args = z.object({
  op: z.enum(['list', 'confirm', 'strike', 'fix', 'start']), id: z.string().trim().min(1).optional(), text: z.string().trim().min(1).optional(),
  sources: z.array(z.enum([...LOCAL, 'mail'])).min(1).optional(),
});
const DESCRIPTION = [
  '初识读来的、主人还没认过的条目（上下文里「读来的，主人没确认过」那一段，方括号里是 id）。',
  'confirm：他认了这条，写进档案或偏好。strike：他说不对、不要。fix：他纠正了说法，text 给改好的一句话，写进去的是改后的。三样都只在他这一轮亲口说了才调，不替他认。',
  'list：看全部还没认的。start：他要再读一次；sources 不给就读本机全部几路（claude、codex、rules、notes），他说要读邮件才加 mail。',
].join('\n');

export const introTools = (intro: Intro): ToolFactory => (env) => [{
  name: 'intro', label: '初识',
  description: DESCRIPTION,
  parameters: { type: 'object', properties: {
    op: { type: 'string', enum: ['list', 'confirm', 'strike', 'fix', 'start'] }, id: { type: 'string' }, text: { type: 'string' },
    sources: { type: 'array', items: { type: 'string', enum: [...LOCAL, 'mail'] } },
  }, required: ['op'], additionalProperties: false },
  execute: async (_id, raw) => {
    const p = args.safeParse(raw);
    if (!p.success) return say('参数不对：op 是 list、confirm、strike、fix、start；confirm、strike、fix 要带 id，fix 还要 text。');
    const a = p.data;
    if (a.op === 'list') return result({ items: intro.view().items.map((i) => ({ id: i.id, kind: i.kind, text: i.text })) });
    // 定时那一轮（读完后开口）里没有他的话：只能问，不能动。
    const src = env.chatIds?.at(-1);
    if (src === undefined) return say('这一轮没有主人的话，先问他，等他回了再动。');
    if (a.op === 'start') {
      const run = intro.start(a.sources ?? [...LOCAL]);
      return run ? result({ ok: true, run: run.id }) : say('已经在读了，等这次读完。');
    }
    if (a.id === undefined) return say('要带 id。');
    if (a.op === 'strike') { const r = intro.strike(a.id); return r.ok ? result(r) : say(r.text); }
    if (a.op === 'fix') {
      if (a.text === undefined) return say('fix 要带 text：改好的一句话。');
      const r = intro.fix(a.id, a.text, src); return r.ok ? result(r) : say(r.text);
    }
    const r = intro.confirm(a.id, src); return r.ok ? result(r) : say(r.text);
  },
}];
