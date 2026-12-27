import type { Hono } from 'hono';
import { z } from 'zod';
import { ACTIVITY_NOTE_MAX, MAIN_CONV } from '@yuan/shared';
import type { ActivityNotePut, CoreEvent } from '@yuan/shared';
import { setNote } from '../activities/note.ts';
import { activityChanged, ownerConv } from '../activities/record.ts';
import { activityDetail, activityOf, listActivities } from '../activities/view.ts';
import type { Ledger } from '../ledger/db.ts';

const Note = z.strictObject({ note: z.string().trim().max(ACTIVITY_NOTE_MAX) }) satisfies z.ZodType<ActivityNotePut>;

export function mountActivities(app: Hono, deps: { ledger: Ledger; emit: (event: CoreEvent) => void }): void {
  const { ledger } = deps;
  app.get('/api/activities', (c) => {
    const conv = c.req.query('conv') ?? MAIN_CONV;
    // 旁聊的事算在父对话名下，它自己没有活动日志。
    if (ownerConv(ledger.db, conv) !== conv) return c.json({ error: '没有这条对话' }, 404);
    return c.json(listActivities(ledger, conv, c.req.query('before')));
  });
  app.get('/api/activities/:id', (c) => {
    const detail = activityDetail(ledger, c.req.param('id'));
    return detail ? c.json(detail) : c.json({ error: '没有这件事' }, 404);
  });
  app.put('/api/activities/:id/note', async (c) => {
    const input = Note.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: `note 要一段话，最多 ${ACTIVITY_NOTE_MAX} 字` }, 400);
    const activity = activityOf(ledger, c.req.param('id'));
    if (!activity) return c.json({ error: '没有这件事' }, 404);
    setNote(ledger, activity.rateId, input.data.note);
    activityChanged(ledger, deps.emit, activity.rateId);
    return c.json(activityOf(ledger, activity.item.id)?.item);
  });
}
