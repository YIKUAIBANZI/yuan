import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { PlanView } from '@yuan/shared';
import { judgeStep, planView, stagePlans, writePlan, type PlanDeps } from '../../src/agent/plans.ts';
import { createHttpApp, StreamHub } from '../../src/http/server.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { boardClient, testWorkers } from '../helpers.ts';
import { forAll } from './kit.ts';

const worker = { adapter: 'claude-agent-acp' as const, executable: process.execPath };
type Op = { kind: 'fail' | 'stop' | 'board' | 'chat' | 'resume' | 'cancel' | 'done'; pick: number };

async function world() {
  const hub = new StreamHub();
  /** 看板手里那份：最后一次收到的清单。 */
  let shown: PlanView | undefined; let pushes = 0;
  hub.subscribe((e) => { if (e.type === 'plan.updated') { shown = e.data; pushes++; } });
  const workers = testWorkers({ first: worker, second: worker });
  const f = yuanFixture({ workers, emit: (e) => hub.publish(e) });
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub, port: () => 8765 });
  const board = await boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  const post = (path: string, body: object = {}) => board(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const tickets = new Tickets(f.ledger);
  const deps: PlanDeps = { tickets, prepare: (step, extra) => ({ ok: true, input: { title: step.title, goal: step.expect, worker: 'first', taskDir: join(f.dataDir, step.key), threadId: extra.threadId, nodeId: 'mac', inputs: [] } }) };
  const written = writePlan(f.ledger, 'w', { id: 'turn-0', threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' }, {
    title: '清单', steps: [{ key: 'one', title: '第一步', expect: '初稿' }, { key: 'two', title: '第二步', expect: '定稿', after: ['one'] }] }, deps);
  if (!written.ok) throw new Error(written.code);
  const id = written.plan.id;
  const ofPlan = () => (f.ledger.db.prepare('SELECT id FROM tickets ORDER BY rowid').all() as { id: string }[]).map((x) => x.id);
  const current = () => { const s = planView(f.ledger, id).steps.find((x) => x.ticket_id && x.status !== 'passed'); return s && { key: s.key, ticket: s.ticket_id as string }; };
  const fail = (stop: boolean) => {
    const c = current(); if (!c || tickets.get(c.ticket)?.status === 'ended') return;
    f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(c.ticket);
    f.ledger.db.prepare("UPDATE assignments SET status='failed' WHERE ticket_id=?").run(c.ticket);
    stagePlans(f.ledger, deps);
    if (stop) judgeStep(f.ledger, `j${c.ticket}`, { planId: id, key: c.key, verdict: 'stop', note: '换人' }, deps);
  };
  return { f, id, deps, post, ofPlan, current, fail, shown: () => shown, show: (p: PlanView) => { shown = p; }, pushes: () => pushes };
}

it('看板或聊天里换人、接着做、取消之后，看板最后收到的清单和账本现算的一样', async () => {
  const counts = { board: 0, chat: 0, resume: 0, cancel: 0, changed: 0, repeated: 0, afterDone: 0 };
  let calls = 0;
  await forAll((d): Op[] => [
    // 多数先让一步失败，接手才有事可做。
    { kind: d.pick(['fail', 'stop', 'stop'] as const), pick: 0 },
    ...d.list((e) => ({ kind: e.pick(['fail', 'stop', 'board', 'board', 'chat', 'chat', 'resume', 'cancel', 'done'] as const), pick: e.int(0, 5) }), 1, 5),
  ], async (ops) => {
    const w = await world();
    let done = false; const taken = new Set<string>();
    for (const op of ops) {
      if (op.kind === 'fail' || op.kind === 'stop') { w.fail(op.kind === 'stop'); w.show(planView(w.f.ledger, w.id)); continue; }
      if (op.kind === 'done') { w.f.ledger.db.prepare("UPDATE plans SET status='done' WHERE id=?").run(w.id); done = true; w.show(planView(w.f.ledger, w.id)); continue; }
      const before = JSON.stringify(planView(w.f.ledger, w.id));
      w.show(planView(w.f.ledger, w.id));
      const all = w.ofPlan(); const ticket = all[op.pick % all.length] as string;
      if (op.kind === 'board') {
        const res = await w.post(`/api/tasks/${ticket}/takeover`, { worker: 'second' });
        if (res.status === 202) { counts.board++; if (taken.has(ticket)) counts.repeated++; taken.add(ticket); if (done) counts.afterDone++; }
      } else if (op.kind === 'chat') {
        const n = ++calls;
        w.f.fake.plan.push({ text: '', toolCalls: [{ name: 'takeover_task', arguments: { ticket_id: ticket, worker: 'second' } }] }, { text: `好${n}` });
        w.f.say(`换人${n}`); await w.f.yuan.settled();
        if (w.ofPlan().length > all.length) counts.chat++;
      } else if (op.kind === 'resume') {
        if ((await w.post(`/api/plans/${w.id}/resume`)).status === 202) counts.resume++;
      } else {
        const nonce = await w.post(`/api/privileged/plans/${w.id}/nonce`);
        if (nonce.status === 200) {
          const res = await w.post(`/api/privileged/plans/${w.id}/cancel`, { nonce: ((await nonce.json()) as { nonce: string }).nonce, confirm_method: 'session_nonce' });
          if (res.status === 200) counts.cancel++;
        }
      }
      const now = planView(w.f.ledger, w.id);
      if (JSON.stringify(now) !== before) counts.changed++;
      expect(w.shown(), `${op.kind} 之后`).toEqual(now);
    }
    await w.f.yuan.close();
  }, { runs: 40 });
  expect(counts.board).toBeGreaterThan(10);
  expect(counts.chat).toBeGreaterThan(5);
  expect(counts.changed).toBeGreaterThan(20);
  expect(Math.min(counts.resume, counts.cancel)).toBeGreaterThan(2);
  expect(Math.min(counts.repeated, counts.afterDone)).toBeGreaterThan(0);
}, 120_000);

it('清单「接着做」：会话还在的原票接着改；工人的会话已经删了的另派一张开工', async () => {
  for (const gone of [false, true]) {
    const w = await world(); const db = w.f.ledger.db;
    const first = w.current() as { key: string; ticket: string };
    db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(first.ticket);
    db.prepare("UPDATE assignments SET status='completed',started_at='2026-01-01' WHERE ticket_id=?").run(first.ticket);
    db.prepare('UPDATE sessions SET external_id=?').run(gone ? null : 'ext');
    stagePlans(w.f.ledger, w.deps);
    judgeStep(w.f.ledger, 'judge', { planId: w.id, key: first.key, verdict: 'stop', note: '少了一节' }, w.deps);
    expect((await w.post(`/api/plans/${w.id}/resume`)).status).toBe(202);
    const step = planView(w.f.ledger, w.id).steps[0];
    expect({ step: step?.status, same: step?.ticket_id === first.ticket }, `会话删了=${gone}`).toEqual({ step: 'running', same: !gone });
    const next = db.prepare("SELECT kind FROM effects WHERE status='pending' AND json_extract(payload,'$.ticketId')=? AND kind IN ('start_assignment','send_steer')").all(step?.ticket_id);
    expect(next, `会话删了=${gone}`).toContainEqual({ kind: gone ? 'start_assignment' : 'send_steer' });
    expect(w.shown()).toEqual(planView(w.f.ledger, w.id));
    await w.f.yuan.close();
  }
});
