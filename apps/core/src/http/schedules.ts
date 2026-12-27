import type { Hono } from 'hono';
import { z } from 'zod';
import type { Schedule, SchedulesResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import type { Scheduler } from '../scheduler/scheduler.ts';
import { deleteSchedule, getSchedule, listViews, updateSchedule, view } from '../scheduler/store.ts';
import { nextAt } from '../scheduler/timing.ts';

const patch = z.strictObject({ enabled: z.boolean().optional(), prompt: z.string().trim().min(1).optional() });

export function mountSchedules(app: Hono, deps: { ledger: Ledger; scheduler: Scheduler; timezone: string }): void {
  const { ledger, scheduler, timezone } = deps;
  const missing = (c: { json: (b: unknown, s: 404) => Response }) => c.json({ error: '没有这条日程' }, 404);

  app.get('/api/schedules', (c) => c.json({ schedules: listViews(ledger) } satisfies SchedulesResponse));

  app.patch('/api/schedules/:id', async (c) => {
    const s = getSchedule(ledger, c.req.param('id'));
    if (!s) return missing(c);
    const p = patch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '只接受 enabled（布尔）和 prompt（非空文字）' }, 400);
    const now = new Date();
    let next_at: string | null | undefined;
    if (p.data.enabled && !s.enabled) {
      const next = nextAt(s, now, timezone);
      if (!next) return c.json({ error: '时间已经过了' }, 400);
      next_at = next.toISOString();
    }
    updateSchedule(ledger, s.id, { enabled: p.data.enabled, prompt: p.data.prompt, next_at }, now);
    scheduler.changed(s.id);
    return c.json(view(ledger, getSchedule(ledger, s.id) as Schedule));
  });

  // 删了 scheduler.changed 查不到这条，不推 schedule.updated；看板删完自己从列表里去掉。
  app.delete('/api/schedules/:id', (c) => {
    const id = c.req.param('id');
    if (!getSchedule(ledger, id)) return missing(c);
    deleteSchedule(ledger, id, new Date());
    scheduler.changed(id);
    return c.json({ ok: true });
  });

  app.post('/api/schedules/:id/run', (c) => {
    const id = c.req.param('id');
    if (!getSchedule(ledger, id)) return missing(c);
    scheduler.runNow(id);
    return c.json({ ok: true }, 202);
  });
}
