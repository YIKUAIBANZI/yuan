import type { Hono } from 'hono';
import { z } from 'zod';
import type { CoreEvent } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { emitInbox } from '../ledger/inbox.ts';
import { attention, recordAttention, recordView } from './episodes.ts';
import { restoreWait, settleWait } from './waits.ts';

const View = z.object({ turn_id: z.string().min(1), chars: z.number().int().nonnegative() });

/** 挂在 mountBoard 之后：会话检查由它的 /api/* 中间件做。 */
export function mountEpisodes(app: Hono, ledger: Ledger, o: { timezone: string; emit: (event: CoreEvent) => void }): void {
  app.get('/api/episodes/:id/attention', (c) => {
    const id = c.req.param('id');
    if (!ledger.db.prepare('SELECT 1 FROM episodes WHERE id=?').get(id)) return c.json({ error: 'episode 不存在' }, 404);
    return c.json(attention(ledger, id));
  });
  // 看板上看到的字由看板自己报（渠道的字在发出时记 read）。
  app.post('/api/attention', async (c) => {
    const input = View.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: 'turn_id、chars 无效' }, 400);
    return c.json({ ok: true, counted: recordView(ledger, input.data.turn_id, input.data.chars) });
  });
  // 看板「待你处理」里那一行的两个动作；回答本身走聊天。
  for (const outcome of ['drop', 'later'] as const) app.post(`/api/waits/:id/${outcome}`, (c) => {
    const id = c.req.param('id');
    const episodeId = (ledger.db.prepare('SELECT episode_id FROM waits WHERE id=?').get(id) as { episode_id: string } | undefined)?.episode_id ?? null;
    if (!settleWait(ledger, { id, outcome, timezone: o.timezone, now: new Date() })) return c.json({ error: '这件事已经不在等了' }, 404);
    recordAttention(ledger, { episodeId, kind: 'confirm', units: 1, via: 'web', ref: id });
    emitInbox(ledger, o.emit);
    return c.json({ ok: true });
  });
  app.post('/api/waits/:id/restore', (c) => {
    if (!restoreWait(ledger, c.req.param('id'))) return c.json({ error: '这件事已经撤不回来了' }, 409);
    emitInbox(ledger, o.emit);
    return c.json({ ok: true });
  });
}
