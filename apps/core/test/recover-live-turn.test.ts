// 启动恢复只收上个进程遗留的轮：本进程刚开的轮归它自己，遗留的定时轮要把运行记录收成终态。
import { expect, it } from 'vitest';
import { openTurn } from '../src/agent/turns.ts';
import { startScheduler } from '../src/scheduler/scheduler.ts';
import { waitFor } from './helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { yuanFixture } from './agent-helpers.ts';

it('本进程在跑的一轮：recoverInterrupted 不动它，放开模型后正常回复，没有「被打断」', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ gate, text: '这是正常的回答' });
  const q = f.say('在吗', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.recoverInterrupted();
  expect(f.turns()).toMatchObject([{ id: `turn-${q.event_id}`, status: 'running' }]);
  expect(f.replies()).toEqual([]);
  gate.release(); await f.yuan.settled();
  expect(f.replies()).toMatchObject([{ text: '这是正常的回答' }]);
  expect(f.replies().some((r) => r.text.includes('被打断'))).toBe(false);
  expect(f.turns()).toMatchObject([{ status: 'replied' }]);
});

it('上个进程遗留的定时轮：重启后重跑，运行记录由重跑那次收尾', async () => {
  const f = yuanFixture();
  const at = new Date().toISOString();
  f.ledger.db.prepare("INSERT INTO schedules (id,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES ('sch-x','晨间整理','cron','0 8 * * *','整理今天的事',1,?,?,?)").run('2099-01-01T00:00:00.000Z', at, at);
  const user = f.writer.user('整理今天的事', 'thr-main', 'schedule:晨间整理');
  f.ledger.recordUser(user);
  const turnId = `turn-${user.event_id}`;
  openTurn(f.ledger, { id: turnId, via: 'web', source: 'schedule', at });
  f.ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?').run(turnId, user.event_id);
  f.ledger.db.prepare("INSERT INTO schedule_runs (id,schedule_id,due_at,started_at,status,late_ms,inbound_id,turn_id) VALUES ('run-x','sch-x',?,?, 'running',0,?,?)").run(at, at, user.event_id, turnId);
  await f.yuan.close();
  const y = f.open();
  const scheduler = startScheduler({ ledger: f.ledger, config: f.config, hub: { publish: () => {} }, accept: () => ({ event_id: 'unused' }), yuan: y, tickMs: 3_600_000 });
  try {
    f.fake.plan.push({ text: '今天三件事' });
    await y.recoverInterrupted(); y.kick(); await y.settled();
    const run = f.ledger.db.prepare("SELECT status,ended_at FROM schedule_runs WHERE id='run-x'").get() as { status: string; ended_at: string | null };
    expect(run.status).toBe('sent');
    expect(run.ended_at).not.toBeNull();
  } finally { scheduler.stop(); }
});
