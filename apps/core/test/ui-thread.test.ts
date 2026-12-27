import { expect, it } from 'vitest';
import type { SettingsResponse, TaskThreadResponse } from '@yuan/shared';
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

it('设置页只读：名字、模型档、工人、阈值；不回 key、地址、可执行文件路径', async () => {
  const f = fixture();
  expect((await f.req('/api/ui/settings')).status).toBe(401);
  await f.auth();
  const response = await f.req('/api/ui/settings'); expect(response.status).toBe(200);
  const raw = await response.text(); const body = JSON.parse(raw) as SettingsResponse;
  expect(body.name).toBe(f.config.agent.name);
  expect(body.models.map(m => m.tier)).toEqual(['router', 'fallback', 'consolidate']);
  expect(body.models[0]).toEqual({ tier: 'router', provider: null, model: null, thinking: null });
  expect(body.thresholds.map(t => t.key)).toEqual(['digest_every_min']);
  for (const t of body.thresholds) expect(t.value).toMatch(/^\d+ (分钟|条|词元)$/);
  expect(raw).not.toMatch(/YUAN_TEST_KEY|base_url|127\.0\.0\.1|executable/);
  // 测试数据目录里的 workers.yaml 是 init 模板：能读出就给名单，读不出给 null，不猜。
  expect(body.workers === null || Array.isArray(body.workers)).toBe(true);
});
