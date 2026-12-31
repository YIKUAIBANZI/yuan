import type { Hono } from 'hono';
import type { RecentView, RecentsResponse } from '@yuan/shared';
import { SYSTEM_TIMEZONE } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { applyJot, CONFLICT, jotSchema } from '../recents/jot.ts';
import { notifications } from '../recents/notifications.ts';
import { localDate } from '../scheduler/timing.ts';
import { allRecents, closeRecent, liveRecents } from '../recents/store.ts';

export function mountRecents(app: Hono, deps: { ledger: Ledger; timezone?: string }): void {
  const { ledger } = deps;

  const timezone = deps.timezone ?? SYSTEM_TIMEZONE;
  const origin = ledger.db.prepare(`SELECT conv, (SELECT id FROM inbound_files WHERE inbound_id=inbound.id
    AND (lower(name) LIKE '%.png' OR lower(name) LIKE '%.jpg' OR lower(name) LIKE '%.jpeg' OR lower(name) LIKE '%.webp') LIMIT 1) image
    FROM inbound WHERE id=?`);
  app.get('/api/notebook', c => c.json({
    today: localDate(new Date(),timezone), timezone, notifications:notifications(ledger),
    entries: allRecents(ledger).filter(r => r.kind !== 'context' || r.remind_at).map(r=>({...r,...(r.src_event_ids[0] && origin.get(r.src_event_ids[0]) as object)}))
  }));
  app.post('/api/notebook', async c => {
    const p = jotSchema(timezone).safeParse(await c.req.json().catch(() => null));
    if (!p.success || p.data.op === 'list' || p.data.op === 'asked') return c.json({error:'检查内容和日期'},400);
    const out = applyJot(ledger,p.data,{srcEventIds:[],timezone,now:new Date(),manual:true});
    return typeof out === 'string' ? c.json({error:out,...(out === CONFLICT && {conflict:true})},409) : c.json(out);
  });

  app.get('/api/recents', (c) => {
    // 两拍清扫之间已过期的也不给：元那边也不再带它。
    const now = new Date().toISOString();
    const rows = liveRecents(ledger).filter((r) => r.kind === 'context' && r.expires_at > now).sort((a, b) =>
      a.on_date && b.on_date ? a.on_date.localeCompare(b.on_date) || (a.at_time ?? '').localeCompare(b.at_time ?? '')
        : a.on_date ? -1 : b.on_date ? 1 : b.touched_at.localeCompare(a.touched_at));
    const recents = rows.map(({ id, text, topic, on_date, at_time, end_date, remind_at, reminded_at, reminder_cancelled_at, source }): RecentView =>
      ({ id, text, topic, on_date, at_time, end_date, remind_at: reminded_at || reminder_cancelled_at ? null : remind_at, source }));
    return c.json({ recents } satisfies RecentsResponse);
  });

  for (const [action, how] of [['done', 'done'], ['drop', 'dropped']] as const) {
    app.post(`/api/recents/:id/${action}`, (c) =>
      closeRecent(ledger, c.req.param('id'), how, new Date()) ? c.json({ ok: true }) : c.json({ error: '没有这条' }, 404));
  }
}
