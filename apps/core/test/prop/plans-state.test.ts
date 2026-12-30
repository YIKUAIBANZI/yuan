import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cancelPlan, judgeStep, planViews, resumePlan, stagePlans, writePlan, type PlanDeps, type PlanTurn, type StepSpec } from '../../src/agent/plans.ts';
import type { DispatchArgs, PrepExtra, Prepared } from '../../src/agent/tools/tasks.ts';
import { awaitingTickets } from '../../src/ledger/accept.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { panelCatalog } from '../../src/http/task-panel.ts';
import { TaskPanel } from '../../src/ledger/task-panel.ts';
import { planHeld, Tickets } from '../../src/ledger/tickets.ts';
import { takeOver } from '../../src/workers/takeover.ts';
import { forAll } from './kit.ts';

let dir: string; let ledger: Ledger; let tickets: Tickets; let deps: PlanDeps; let seq = 0;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-plans-')));
  ledger = new Ledger(dir); tickets = new Tickets(ledger);
  deps = { tickets, prepare: (step, extra) => ({ ok: true, input: { title: step.title, goal: step.expect, worker: 'first', taskDir: join(dir, 'tasks', step.key),
    threadId: extra.threadId, nodeId: 'mac', inputs: extra.inputs.map((id) => ({ ticket_id: id, title: id })) } }) };
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const chat: PlanTurn = { id: 'turn-1', threadId: 'thr-main', episodeId: null, srcEventIds: ['in-1'], source: 'chat' };
const step = (key: string, ...after: string[]): StepSpec => ({ key, title: key, expect: key, ...(after.length && { after }) });
const create = (steps: StepSpec[]) => { const r = writePlan(ledger, 'write', chat, { title: '清单', steps }, deps); if (!r.ok) throw new Error(r.code); return r.plan.id; };
const plan = () => planViews(ledger)[0] as ReturnType<typeof planViews>[number];
const stepOf = (key: string) => plan().steps.find((s) => s.key === key) as ReturnType<typeof plan>['steps'][number];
const ticketId = (key: string) => stepOf(key).ticket_id as string;
const end = (id: string, outcome: 'done' | 'failed') => {
  const a = tickets.latest(id) as NonNullable<ReturnType<Tickets['latest']>>;
  if (a.status === 'queued') tickets.transition(a.id, 'starting');
  if (tickets.latest(id)?.status === 'starting') tickets.transition(a.id, 'running');
  tickets.transition(a.id, outcome === 'done' ? 'completed' : 'failed');
  tickets.setState(id, 'ended', outcome);
};
const confirmStop = (id: string) => { tickets.transition((tickets.latest(id) as { id: string }).id, 'stopped'); tickets.setState(id, 'ended', 'cancelled'); };
const stage = () => stagePlans(ledger, deps);
const judge = (key: string, verdict: 'pass' | 'redo' | 'stop') => judgeStep(ledger, `judge-${++seq}`, { planId: plan().id, key, verdict, ...(verdict !== 'pass' && { note: '原因' }) }, deps);
const must = (r: { ok: boolean }) => { expect(r).toMatchObject({ ok: true }); };
const openCards = () => (ledger.db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE id LIKE 'plan:%:stopped:%' AND status='open'").get() as { n: number }).n;
const prepareArgs = (args: DispatchArgs, extra: PrepExtra): Prepared => ({ ok: true, input: { title: args.title, goal: args.goal, worker: args.worker ?? 'second', taskDir: join(dir, `takeover-${++seq}`),
  threadId: extra.threadId, nodeId: 'mac', continueFrom: { ticket_id: extra.continueFrom ?? '', title: args.title, worker: 'first', reason: '没做成' } } });
const take = (from: string, prepare = prepareArgs) => takeOver({ ledger, prepare }, from, 'second');

describe('清单状态机里复现出的反例', () => {
  it('停下的清单手上总有一张没处理的卡', () => {
    create([step('a')]);
    end(ticketId('a'), 'failed'); stage(); must(judge('a', 'stop'));
    expect(openCards()).toBe(1);
    must(take(ticketId('a')));
    end(ticketId('a'), 'failed'); stage(); must(judge('a', 'stop'));
    expect(plan()).toMatchObject({ status: 'stopped', stop_reason: 'stopped' });
    expect(openCards()).toBe(1);
  });

  it.fails('接着做之后旧的那次取消不再停掉清单', () => {
    create([step('a')]);
    must(cancelPlan(ledger, tickets, plan().id));
    expect(tickets.latest(ticketId('a'))?.status).toBe('stop_requested');
    must(resumePlan(ledger, plan().id, () => null));
    expect(plan().status).toBe('active');
    confirmStop(ticketId('a')); stage();
    expect(plan()).toMatchObject({ status: 'active', stop_reason: null });
  });

  it.fails('接着做被拒绝时账本一点不变', () => {
    create([step('a'), step('b'), step('z', 'a', 'b')]);
    end(ticketId('a'), 'failed'); end(ticketId('b'), 'failed'); stage(); must(judge('a', 'stop')); must(judge('b', 'stop'));
    const snapshot = () => ['plans', 'plan_steps', 'tickets', 'effects', 'steers', 'inbox_items'].map((t) => ledger.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
    const before = snapshot();
    let calls = 0;
    const r = resumePlan(ledger, plan().id, (id) => {
      const got = take(id, ++calls === 1 ? prepareArgs : () => ({ ok: false, code: 'worker_unavailable', text: '工人派不出去' }));
      return got.ok ? got.ticket_id : got;
    });
    expect({ calls, ok: r.ok }).toEqual({ calls: 2, ok: false });
    expect(snapshot()).toEqual(before);
  });

  it('在过清单里的票一直认得出是清单的票', () => {
    create([step('a')]);
    const old = ticketId('a');
    end(old, 'done'); stage(); must(judge('a', 'stop'));
    expect(planHeld(ledger, old)).toBe(true);
    must(writePlan(ledger, 'rewrite', { ...chat, id: 'turn-2' }, { planId: plan().id, title: '清单', steps: [step('b')] }, deps));
    expect({ held: planHeld(ledger, old), awaiting: awaitingTickets(ledger).map((t) => t.id).includes(old) }).toEqual({ held: true, awaiting: false });
  });
});

it('清单随便折腾：停下就有卡、没停就没卡，进行中总有一步能走，清单派过的票一直认得出，重新开工的不藏在已收起里', async () => {
  const OPS = ['ok', 'ok', 'ok', 'ok', 'halt', 'halt', 'halt', 'done', 'failed', 'failed', 'pass', 'redo', 'stop', 'stop', 'cancel', 'resume', 'take', 'take', 'take', 'rewrite', 'hide', 'hide', 'hide', 'due'] as const;
  const seen = { restopped: 0, partial: 0, took: 0, dropped: 0, done: 0, shownAgain: 0, undone: 0, partialShown: 0 };
  const panel = new TaskPanel(ledger, () => panelCatalog(ledger, 'Asia/Shanghai'));
  /** 从列表移除过：已经收起，或还在撤销期里。 */
  const hidden = () => ({ put: panel.snapshot().items.some((i) => i.kind === 'plan' && i.dismissed_at !== null), pending: panel.snapshot().drops.some((x) => x.kind === 'plan') });
  await forAll((d) => d.list((x) => ({ op: x.pick(OPS), at: x.int(0, 5), keep: x.int(0, 7) }), 2, 14), (ops) => {
    ledger.db.exec('SAVEPOINT run');
    try {
      const id = create([step('a'), step('b'), step('z', 'a', 'b')]);
      const stopped = new Set<string>();
      let fresh = 0;
      for (const o of ops) {
        const steps = plan().steps;
        // 判了重做的那张票要等续跑效果执行，这里不扮工人进程，只结束还有一轮没跑完的。
        const running = steps.filter((s) => s.status === 'running' && s.ticket_id && tickets.get(s.ticket_id)?.status !== 'ended' && ['queued', 'starting', 'running'].includes(tickets.latest(s.ticket_id)?.status ?? ''));
        const judging = steps.filter((s) => s.status === 'judging');
        const pick = <T,>(list: T[]) => list[o.at % (list.length || 1)];
        const was = { status: plan().status, ...hidden() };
        let took = false;
        // 顺利的那条路：做完并判过，清单才走得到头。
        if (o.op === 'ok') {
          const s = pick(running);
          if (s) { end(s.ticket_id as string, 'done'); stage(); }
          const j = pick(plan().steps.filter((s) => s.status === 'judging'));
          if (j) judge(j.key, 'pass');
        } else if (o.op === 'halt') {
          // 没做成、元判停下。
          const s = pick(running);
          if (s) {
            end(s.ticket_id as string, 'failed'); stage();
            if (judge(s.key, 'stop').ok) { if (stopped.has(s.key)) seen.restopped++; stopped.add(s.key); }
          }
        } else if (o.op === 'hide') { if (!was.put && !was.pending) panel.drop({ kind: 'plan', id }, panel.rev()); }
        else if (o.op === 'due') panel.commitDue(Date.now() + 9000);
        else if (o.op === 'done' || o.op === 'failed') { const s = pick(running); if (s) end(s.ticket_id as string, o.op); }
        else if (o.op === 'pass' || o.op === 'redo' || o.op === 'stop') {
          const s = pick(judging);
          if (s && judge(s.key, o.op).ok && o.op === 'stop') { if (stopped.has(s.key)) seen.restopped++; stopped.add(s.key); }
        } else if (o.op === 'cancel') {
          // 停止当场确认；确认之前就接着做的那种另有一条。
          if (cancelPlan(ledger, tickets, id).ok) for (const s of running) confirmStop(s.ticket_id as string);
        } else if (o.op === 'resume') resumePlan(ledger, id, () => null);
        else if (o.op === 'take') {
          const s = pick(steps.filter((s) => s.ticket_id && tickets.get(s.ticket_id)?.status === 'ended' && tickets.get(s.ticket_id)?.outcome !== 'done'));
          if (s && take(s.ticket_id as string).ok) { took = true; seen.took++; if (plan().status === 'stopped') seen.partial++; }
        } else {
          // 重写：开过工还停不下来的要原样留着，别的可以删，再添一步新的。
          const locked = (s: (typeof steps)[number]) => ['running', 'judging', 'passed'].includes(s.status);
          const rest = steps.filter((s) => s.key !== 'z' && (locked(s) || (o.keep >> (s.key === 'a' ? 0 : 1)) % 2 === 1)).map((s) => s.key);
          if (o.keep >= 4) rest.push(`n${++fresh}`);
          const next = [...rest.map((key) => step(key)), step('z', ...rest)];
          const dropped = steps.filter((s) => s.ticket_id && !next.some((n) => n.key === s.key)).length;
          if (writePlan(ledger, `rw-${++seq}`, chat, { planId: id, title: '清单', steps: next }, deps).ok) seen.dropped += dropped;
        }
        stage();
        const p = plan();
        // 停着的清单又开工，或换人接手了其中一步：放回列表，撤销期里的移除作废，到点也不再收。
        if (took || (was.status === 'stopped' && p.status === 'active')) {
          expect(hidden(), o.op).toEqual({ put: false, pending: false });
          if (was.put) seen.shownAgain++;
          if (was.pending) seen.undone++;
          if (took && p.status === 'stopped' && (was.put || was.pending)) seen.partialShown++;
        }
        expect(openCards() > 0).toBe(p.status === 'stopped' && p.stop_reason === 'stopped');
        const passed = new Set(p.steps.filter((s) => s.status === 'passed').map((s) => s.key));
        if (p.status === 'active') expect(p.steps.some((s) => s.status === 'running' || s.status === 'judging' || (s.status === 'pending' && s.after.every((k) => passed.has(k))))).toBe(true);
        const last = p.status === 'done' ? p.steps.find((s) => s.key === 'z')?.ticket_id : undefined;
        for (const t of ledger.db.prepare('SELECT id FROM tickets').all() as { id: string }[]) expect([t.id, planHeld(ledger, t.id)]).toEqual([t.id, t.id !== last]);
        if (p.status === 'done') seen.done++;
      }
    } finally { ledger.db.exec('ROLLBACK TO run'); ledger.db.exec('RELEASE run'); }
  }, { runs: 400 });
  const { partialShown, ...rest } = seen;
  for (const [name, n] of Object.entries(rest)) expect(n, name).toBeGreaterThan(5);
  expect(partialShown).toBeGreaterThan(0);
}, 180_000);
