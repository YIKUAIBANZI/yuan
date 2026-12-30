import { expect, it } from 'vitest';
import type { TaskThreadResponse } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';

it('线程详情：未配对 401；有票给目标原文，意图帧缺失为 null；不存在 404', async () => {
  const f = fixture();
  expect((await f.req(`/api/ui/tasks/${f.ticket.id}/thread`)).status).toBe(401);
  await f.auth();
  const body = await (await f.req(`/api/ui/tasks/${f.ticket.id}/thread`)).json() as TaskThreadResponse;
  expect(body).toMatchObject({ id: f.ticket.id, goal: 'goal', intent_frame: null });
  expect(typeof body.created_at).toBe('string');
  expect((await f.req('/api/ui/tasks/tkt-none/thread')).status).toBe(404);
});

it('线程详情：意图帧只取合法字段；工人未结束时 ended_at 为 null', async () => {
  const f = fixture(); await f.auth();
  const mandate = JSON.parse((f.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(f.ticket.id) as { mandate: string }).mandate) as Record<string, unknown>;
  f.ledger.db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...mandate, intent_frame: { text: '只导当前这一天', assumptions: ['当前这一天', 3, ''] } }), f.ticket.id);
  f.ledger.db.prepare("UPDATE assignments SET started_at='2026-11-08T00:00:00Z', ended_at=NULL WHERE ticket_id=?").run(f.ticket.id);
  const body = await (await f.req(`/api/ui/tasks/${f.ticket.id}/thread`)).json() as TaskThreadResponse;
  expect(body.intent_frame).toEqual({ text: '只导当前这一天', assumptions: ['当前这一天'] });
  expect(body.started_at).toBe('2026-11-08T00:00:00Z'); expect(body.ended_at).toBeNull();
  f.ledger.db.prepare("UPDATE assignments SET ended_at='2026-11-08T00:07:58Z' WHERE ticket_id=?").run(f.ticket.id);
  expect((await (await f.req(`/api/ui/tasks/${f.ticket.id}/thread`)).json() as TaskThreadResponse).ended_at).toBe('2026-11-08T00:07:58Z');
});
