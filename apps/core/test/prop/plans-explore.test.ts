import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptTakeover, cancelPlan, judgeStep, planViews, resumePlan, stagePlans, writePlan, type PlanDeps, type PlanTurn, type StepSpec } from '../../src/agent/plans.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { explore } from './kit.ts';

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
describe('状态空间搜索', () => {
  it('清单做完必全过、始终单终点无环、主人没插手时每步最多重做一次、同号重写不改账本', () => {
    const diamond = [step('a'), step('b'), step('c', 'a', 'b')];
    // 三步清单的深处从两个前置都过了的地方接着搜。
    const shapes: { steps: StepSpec[]; depth: number; passed?: string[] }[] = [{ steps: [step('a')], depth: 5 }, { steps: [step('a'), step('b', 'a')], depth: 4 }, { steps: diamond, depth: 3 }, { steps: diamond, depth: 3, passed: ['a', 'b'] }];
    ledger.db.exec('CREATE TABLE probe (key TEXT PRIMARY KEY, n INTEGER NOT NULL)');
    const seen = { done: 0, redo: 0, replay: 0, frozen: 0 };
    let states = 0;
    for (const { steps, depth, passed = [] } of shapes) {
      ledger.db.exec('SAVEPOINT shape');
      const id = create(steps);
      for (const key of passed) { end(ticketId(key), 'done'); stage(); must(judge(key, 'pass')); }
      const keys = steps.map((s) => s.key);
      const ops: Record<string, () => void> = {
        stage: () => { stage(); },
        cancel: () => { if (!cancelPlan(ledger, tickets, id).ok) throw new Error('不让'); },
        // 主人插手（接着做、重写）以后重做次数重新算。
        resume: () => { if (!resumePlan(ledger, id, () => null).ok) throw new Error('不让'); ledger.db.exec('DELETE FROM probe'); },
        rewrite: () => {
          const op = `rw-${++seq}`; const input = { planId: id, title: '清单', steps };
          if (!writePlan(ledger, op, chat, input, deps).ok) throw new Error('不让');
          const snapshot = () => JSON.stringify(['plans', 'plan_steps', 'tickets', 'effects', 'plan_revisions'].map((t) => ledger.db.prepare(`SELECT * FROM ${t}`).all()));
          const before = snapshot();
          const again = writePlan(ledger, op, chat, input, deps);
          expect(again.ok).toBe(true); expect(snapshot()).toBe(before); seen.replay++;
          ledger.db.exec('DELETE FROM probe');
        },
      };
      for (const key of keys) {
        for (const verdict of ['pass', 'redo', 'stop'] as const) ops[`${verdict} ${key}`] = () => {
          if (!judge(key, verdict).ok) throw new Error('不让');
          if (verdict === 'redo') { ledger.db.prepare('INSERT INTO probe VALUES (?,1) ON CONFLICT(key) DO UPDATE SET n=n+1').run(key); seen.redo++; }
        };
        for (const outcome of ['done', 'failed'] as const) ops[`${outcome} ${key}`] = () => { const s = stepOf(key); if (s.status !== 'running' || !s.ticket_id || tickets.get(s.ticket_id)?.status === 'ended' || tickets.latest(s.ticket_id)?.status === 'stop_requested') throw new Error('不让'); end(s.ticket_id, outcome); stage(); };
        ops[`confirm ${key}`] = () => { const t = stepOf(key).ticket_id; if (!t || tickets.latest(t)?.status !== 'stop_requested') throw new Error('不让'); confirmStop(t); stage(); };
      }
      const r = explore(ledger.db, {
        depth, ops,
        key: () => {
          const p = plan();
          return JSON.stringify([p.status, p.stop_reason, p.steps.map((s) => [s.status, s.redo_of !== null, s.ticket_id && [tickets.get(s.ticket_id)?.status, tickets.get(s.ticket_id)?.outcome, tickets.latest(s.ticket_id)?.status]]), ledger.db.prepare('SELECT * FROM probe ORDER BY key').all(), openCards()]);
        },
        invariant: () => {
          const p = plan();
          const waited = new Set(p.steps.flatMap((s) => s.after));
          expect(p.steps.filter((s) => !waited.has(s.key))).toHaveLength(1);
          const reaches = (from: string, seenKeys: string[]): boolean => seenKeys.includes(from) || (p.steps.find((s) => s.key === from)?.after ?? []).some((a) => reaches(a, [...seenKeys, from]));
          for (const s of p.steps) expect(reaches(s.key, [])).toBe(false);
          for (const row of ledger.db.prepare('SELECT n FROM probe').all() as { n: number }[]) expect(row.n).toBeLessThanOrEqual(1);
          if (p.status !== 'done') return;
          seen.done++;
          expect(p.steps.every((s) => s.status === 'passed')).toBe(true);
          expect(writePlan(ledger, `after-${++seq}`, chat, { planId: id, title: '清单', steps }, deps)).toMatchObject({ ok: false, code: 'plan_done' });
          expect(cancelPlan(ledger, tickets, id)).toMatchObject({ ok: false, code: 'plan_done' });
          for (const s of p.steps) {
            expect(judge(s.key, 'pass')).toMatchObject({ ok: false, code: 'not_judging' });
            expect(adoptTakeover(ledger, s.ticket_id as string, 'tkt-none')).toBeUndefined();
          }
          seen.frozen++;
        },
      });
      states += r.states;
      ledger.db.exec('ROLLBACK TO shape'); ledger.db.exec('RELEASE shape');
    }
    expect(states).toBeGreaterThan(150);
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(0);
  });
});
