import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { TasksResponse } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets, planHeld } from '../src/ledger/tickets.ts';
import { judgeStep, planView, stagePlans, writePlan, type PlanDeps } from '../src/agent/plans.ts';
import { takeOver } from '../src/workers/takeover.ts';
import type { DispatchArgs, PrepExtra, Prepared } from '../src/agent/tools/tasks.ts';
import { fixture as boardFixture } from './m3-fixture.ts';

let dir: string; let ledger: Ledger; let tickets: Tickets; let deps: PlanDeps;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-plan-takeover-'));
  ledger = new Ledger(dir); tickets = new Tickets(ledger);
  deps = { tickets, prepare: (step, extra) => ({ ok: true, input: {
    title: step.title, goal: step.expect, worker: step.worker ?? 'first', taskDir: join(dir, step.key),
    threadId: extra.threadId, nodeId: 'mac', inputs: extra.inputs.map(id => ({ ticket_id: id, title: id })),
  } }) };
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const prepare = (args: DispatchArgs, extra: PrepExtra): Prepared => ({ ok: true, input: {
  title: args.title, goal: args.goal, worker: args.worker ?? 'second', taskDir: join(dir, 'takeover'),
  threadId: extra.threadId, nodeId: 'mac', continueFrom: {
    ticket_id: extra.continueFrom ?? '', title: args.title, worker: 'first', reason: '额度用完',
  },
} });
function create() {
  const r = writePlan(ledger, 'write', { id: 'turn-1', threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' }, {
    title: '三步清单', steps: [
      { key: 'one', title: '第一步', expect: '初稿' },
      { key: 'two', title: '第二步', expect: '核对', after: ['one'] },
      { key: 'three', title: '第三步', expect: '定稿', after: ['two'] },
    ],
  }, deps);
  if (!r.ok) throw new Error(r.code);
  const id = r.plan.id;
  finish(ticket(id, 'one'), 'done'); stagePlans(ledger, deps); judge(id, 'one', 'pass');
  const old = ticket(id, 'two'); finish(old, 'failed'); stagePlans(ledger, deps);
  return { id, old };
}
function ticket(id: string, key: string): string {
  const value = planView(ledger, id).steps.find(s => s.key === key)?.ticket_id;
  if (!value) throw new Error(`步骤 ${key} 没开工`);
  return value;
}
function finish(id: string, outcome: 'done' | 'failed') {
  ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, id);
  ledger.db.prepare("UPDATE assignments SET status=? WHERE ticket_id=?").run(outcome === 'done' ? 'completed' : 'failed', id);
}
function judge(id: string, key: string, verdict: 'pass' | 'stop') {
  const r = judgeStep(ledger, `judge:${key}:${verdict}`, { planId: id, key, verdict, ...(verdict === 'stop' && { note: '工人额度用完，请换人' }) }, deps);
  if (!r.ok) throw new Error(r.code);
  return r;
}
function takeover(old: string, worker = 'second') {
  const r = takeOver({ ledger, prepare }, old, worker);
  if (!r.ok) throw new Error(r.code);
  return r.ticket_id;
}

it('失败步骤停清单后换人：保留依赖、恢复清单，接手交付重新叫醒判分并推进下一步', () => {
  const { id, old } = create(); judge(id, 'two', 'stop');
  expect(planView(ledger, id)).toMatchObject({ status: 'stopped', stop_reason: 'stopped' });
  const next = takeover(old);
  expect(next).not.toBe(old);
  expect(planView(ledger, id)).toMatchObject({ status: 'active', stop_reason: null, steps: [
    { key: 'one', status: 'passed' },
    { key: 'two', after: ['one'], status: 'running', ticket_id: next, worker: 'second', note: null },
    { key: 'three', after: ['two'], status: 'pending' },
  ] });
  expect(tickets.view(next)?.plan).toMatchObject({ id, key: 'two', held: true });
  expect(planHeld(ledger, old)).toBe(true);
  expect(ledger.db.prepare("SELECT status FROM inbox_items WHERE id LIKE 'plan:%:stopped:%'").all()).toEqual([{ status: 'resolved' }]);
  finish(next, 'done');
  expect(stagePlans(ledger, deps)).toMatchObject({ woke: true, changed: [id] });
  expect(planView(ledger, id).steps[1]).toMatchObject({ status: 'judging', ticket_id: next });
  expect(ledger.db.prepare("SELECT body FROM inbound WHERE source='plan' AND ticket_id=?").get(next)).toMatchObject({ body: expect.stringContaining(`步骤 two「第二步」结束了：票 ${next}`) });
  expect(stagePlans(ledger, deps).woke).toBe(false);
  judge(id, 'two', 'pass');
  const last = ticket(id, 'three');
  expect(planView(ledger, id).steps.map(s => s.status)).toEqual(['passed', 'passed', 'running']);
  expect(JSON.parse(tickets.get(last)?.mandate ?? '{}')).toMatchObject({ inputs: [{ ticket_id: next }] });
  finish(last, 'done'); stagePlans(ledger, deps); judge(id, 'three', 'pass');
  expect(planView(ledger, id).status).toBe('done');
});

it('清单仍 active 时接手失败票，换绑后旧叫醒不会继续判旧票', () => {
  const { id, old } = create();
  const next = takeover(old);
  expect(planView(ledger, id).steps[1]).toMatchObject({ status: 'running', ticket_id: next, worker: 'second' });
  expect(judgeStep(ledger, 'stale', { planId: id, key: 'two', verdict: 'stop', note: '旧票失败' }, deps)).toMatchObject({ ok: false, code: 'not_judging' });
  expect(planView(ledger, id).status).toBe('active');
});

it('重复点接手不重复换绑，接手票再失败换人仍属于同一步', () => {
  const { id, old } = create(); judge(id, 'two', 'stop');
  const next = takeover(old);
  expect(takeover(old, 'third')).toBe(next);
  expect(planView(ledger, id).steps[1]?.ticket_id).toBe(next);
  finish(next, 'failed'); stagePlans(ledger, deps); judge(id, 'two', 'stop');
  const third = takeover(next, 'third');
  expect(planView(ledger, id).steps[1]).toMatchObject({ status: 'running', ticket_id: third, worker: 'third' });
  expect([old, next].map(t => planHeld(ledger, t))).toEqual([true, true]);
  expect(takeover(old)).toBe(next);
  expect(planView(ledger, id).steps[1]?.ticket_id).toBe(third);
});

it('接手准备失败不恢复清单、不清停卡、不更换步骤票', () => {
  const { id, old } = create(); judge(id, 'two', 'stop');
  const before = planView(ledger, id);
  const r = takeOver({ ledger, prepare: () => ({ ok: false, code: 'worker_unavailable', text: '工人不可用' }) }, old, 'second');
  expect(r).toMatchObject({ ok: false, code: 'worker_unavailable' });
  expect(planView(ledger, id)).toEqual(before);
  expect(ledger.db.prepare("SELECT status FROM inbox_items WHERE id LIKE 'plan:%:stopped:%'").all()).toEqual([{ status: 'open' }]);
});

it('已完成清单的旧失败票被接手不重新打开清单', () => {
  const { id, old } = create();
  ledger.db.prepare("UPDATE plans SET status='done' WHERE id=?").run(id);
  const before = planView(ledger, id);
  const next = takeover(old);
  expect(planView(ledger, id)).toEqual(before);
  expect(tickets.view(next)?.plan).toBeUndefined();
});

it('看板换人后返回的任务、清单详情和实时事件同时指向接手票', async () => {
  const f = boardFixture(); await f.auth();
  const boardDeps: PlanDeps = { tickets: f.tickets, prepare: (step, extra) => ({ ok: true, input: {
    title: step.title, goal: step.expect, repo: f.repo, worker: 'fake', threadId: extra.threadId, nodeId: 'mac', completion: [],
  } }) };
  const r = writePlan(f.ledger, 'board-plan', { id: 'turn-board', threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' }, {
    title: '看板接手清单', steps: [{ key: 'work', title: '失败步骤', expect: '交产物' }],
  }, boardDeps);
  if (!r.ok) throw new Error(r.code);
  const old = r.plan.steps[0]?.ticket_id;
  if (!old) throw new Error('步骤没有开工');
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(old);
  f.ledger.db.prepare("UPDATE assignments SET status='failed',error='额度用完' WHERE ticket_id=?").run(old);
  stagePlans(f.ledger, boardDeps);
  judgeStep(f.ledger, 'board-stop', { planId: r.plan.id, key: 'work', verdict: 'stop', note: '请换人' }, boardDeps);
  const res = await f.req(`/api/tasks/${old}/takeover`, { worker: 'fake' });
  expect(res.status).toBe(202);
  const body = await res.json() as { ticket_id: string; task: { plan?: { id: string; key: string; held: boolean } } };
  expect(body.task.plan).toEqual({ id: r.plan.id, key: 'work', held: true });
  const list = await (await f.req('/api/tasks')).json() as TasksResponse;
  expect(list.plans.find(p => p.id === r.plan.id)).toMatchObject({ status: 'active', steps: [{ key: 'work', status: 'running', ticket_id: body.ticket_id, worker: 'fake' }] });
  expect(f.events).toContainEqual(expect.objectContaining({ type: 'plan.updated', data: expect.objectContaining({ id: r.plan.id, status: 'active', steps: expect.arrayContaining([expect.objectContaining({ ticket_id: body.ticket_id, status: 'running' })]) }) }));
});
