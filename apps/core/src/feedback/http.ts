import type { Hono } from 'hono';
import { z } from 'zod';
import type { AssistantMessage, ReactionPut, ReactionsResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { readArchiveLines } from '../memory/archive.ts';
import { rate } from './index.ts';
import { react, reactionsOf } from './reactions.ts';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// 一个表情：单个字形、里面有表情符号；长度上限挡住拼得很长的组合序列。
const Reaction = z.strictObject({
  emoji: z.string().max(32).refine((s) => [...graphemes.segment(s)].length === 1 && /\p{Extended_Pictographic}/u.test(s)),
  on: z.boolean(),
}) satisfies z.ZodType<ReactionPut>;

const Rate = z.object({ target_kind: z.enum(['reply', 'result']), target_id: z.string().min(1), signal: z.enum(['praise', 'reject']).nullable() });

/** 挂在 mountBoard 之后：会话检查由它的 /api/* 中间件做。 */
export function mountFeedback(app: Hono, ledger: Ledger, /** 哪一轮的评价变了。 */ rated: (turnId: string) => void): void {
  app.post('/api/feedback', async (c) => {
    const input = Rate.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: 'target_kind、target_id、signal 无效' }, 400);
    const { target_kind, target_id, signal } = input.data;
    if (!rate(ledger, target_kind, target_id, signal)) return c.json({ error: '对象不存在' }, 404);
    if (target_kind === 'reply') rated(target_id);
    return c.json({ ok: true });
  });
  app.put('/api/messages/:event_id/reactions', async (c) => {
    const input = Reaction.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: 'emoji、on 无效' }, 400);
    const id = c.req.param('event_id');
    // 只认元这边说的话；元自己点的表情不是话。
    const said = readArchiveLines(ledger.dataDir).find((e): e is AssistantMessage => e.type === 'assistant_message' && e.event_id === id && e.reaction_to === undefined);
    if (!said || !react(ledger, said, input.data.emoji, input.data.on)) return c.json({ error: '没有这句话' }, 404);
    rated(said.turn_id);
    return c.json({ reactions: reactionsOf(ledger, said) } satisfies ReactionsResponse);
  });
}
