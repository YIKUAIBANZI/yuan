import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { SchedulesResponse, ScheduleView } from '@yuan/shared';
import { mountSchedules } from '../src/http/schedules.ts';
import { dueSchedules, seedFactory } from '../src/scheduler/store.ts';
import { schedFixture } from './scheduler-helpers.ts';

function setup() {
  const f = schedFixture('2026-11-10T08:00:00+08:00');
  const app = new Hono();
  mountSchedules(app, { ledger: f.ledger, scheduler: f.scheduler, timezone: 'Asia/Shanghai' });
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const list = async () => ((await (await call('GET', '/api/schedules')).json()) as SchedulesResponse).schedules;
  return { f, call, list };
}

it('GET 不列已删的、不列响过的一次性；runs 最近 7 次老的在前', async () => {
  const { f, call, list } = setup();
  const put = f.ledger.db.prepare("INSERT INTO schedules (id,name,kind,at,prompt,enabled,next_at,created_at,updated_at,deleted_at) VALUES (?,?,'once',?,'p',?,?,'x','x',?)");
  put.run('gone', '删了', 'x', 1, 'x', 'x');
  put.run('fired', '响过', 'x', 0, null, null);
  put.run('pending', '还没响', 'x', 1, '2099-01-01T00:00:00.000Z', null);
  f.ledger.db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,status) VALUES ('r0','fired','x','sent')").run();
  for (let i = 0; i < 9; i++) f.ledger.db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,status) VALUES (?,'sch-morning',?,'sent')").run(`m${i}`, `2026-11-0${i + 1}T00:00:00.000Z`);
  void call;
  const all = await list();
  expect(all.map((s) => s.id).sort()).toEqual(['pending', 'sch-evening', 'sch-morning']);
  const morning = all.find((s) => s.id === 'sch-morning') as ScheduleView;
  expect(morning.runs.map((r) => r.id)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
  // 每次运行带着那句提示词的事件号，看板拿它跳回这一次的回复；还没落盘的是 null。
  expect(morning.runs.at(-1)).toHaveProperty('inbound_id', null);
});

it('PATCH 开关和改提示词；重新打开 cron 从现在起重算 next_at', async () => {
  const { f, call, list } = setup();
  let r = await call('PATCH', '/api/schedules/sch-morning', { enabled: false });
  expect(((await r.json()) as ScheduleView).enabled).toBe(false);
  f.ledger.db.prepare("UPDATE schedules SET next_at='2000-01-01T00:00:00.000Z' WHERE id='sch-morning'").run();
  r = await call('PATCH', '/api/schedules/sch-morning', { enabled: true, prompt: '新的提示词' });
  const v = (await r.json()) as ScheduleView;
  expect(v).toMatchObject({ enabled: true, prompt: '新的提示词' });
  expect(Date.parse(v.next_at as string)).toBeGreaterThan(Date.now());
  expect((await list()).find((s) => s.id === 'sch-morning')?.prompt).toBe('新的提示词');
});

it('PATCH 打开已过期的一次性报 400；坏请求 400；不存在 404', async () => {
  const { f, call } = setup();
  f.ledger.db.prepare("INSERT INTO schedules (id,name,kind,at,prompt,enabled,next_at,created_at,updated_at) VALUES ('old','旧','once','2020-01-01T00:00:00.000Z','p',0,NULL,'x','x')").run();
  const r = await call('PATCH', '/api/schedules/old', { enabled: true });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error: '时间已经过了' });
  expect((await call('PATCH', '/api/schedules/sch-morning', { name: '改名' })).status).toBe(400);
  expect((await call('PATCH', '/api/schedules/nope', { enabled: true })).status).toBe(404);
});

it('POST run 返回 202 并真的交给元', async () => {
  const { f, call } = setup();
  const r = await call('POST', '/api/schedules/sch-evening/run');
  expect(r.status).toBe(202);
  expect(f.accepted).toHaveLength(1);
  expect(f.accepted[0]?.scheduleName).toBe('晚间收尾');
  expect((await call('POST', '/api/schedules/nope/run')).status).toBe(404);
});

it('DELETE 之后列表里没有、再删 404、到点不再跑，重新种出厂日程也不会种回来', async () => {
  const { f, call, list } = setup();
  const r = await call('DELETE', '/api/schedules/sch-morning');
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true });
  expect((await list()).map((s) => s.id)).not.toContain('sch-morning');
  expect((await call('DELETE', '/api/schedules/sch-morning')).status).toBe(404);
  expect((await call('DELETE', '/api/schedules/nope')).status).toBe(404);
  f.clock.ms = Date.parse('2026-11-10T08:05:00+08:00');
  f.tick();
  expect(f.accepted).toEqual([]);
  seedFactory(f.ledger, 'Asia/Shanghai', new Date(f.clock.ms));
  expect((await list()).map((s) => s.id)).not.toContain('sch-morning');
  expect(dueSchedules(f.ledger, new Date(f.clock.ms)).map((s) => s.id)).not.toContain('sch-morning');
});
