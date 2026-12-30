import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { TaskView } from '@yuan/shared';
import { tick, world } from './board-kit.ts';
import { forAll } from '../../../core/test/prop/kit.ts';

afterEach(() => vi.unstubAllGlobals());

const task = (i: number, plan: string | null, events: number): TaskView => ({ id: `t${i}`, rev: 1, report_mode: 'phase', assignment_ids: [`a${i}`], title: `任务${i}`, worker: 'fake', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], wording: { recorded: '', delivered: null, confirmed: null },
  events: Array.from({ length: events }, (_, n) => ({ id: i * 10 + n + 1, ts: '2026-12-01T00:00:00Z', assignment_id: `a${i}`, type: 'message', payload: { text: 'x' } })) as unknown as TaskView['events'],
  ...plan && { plan: { id: plan, key: `k${i}`, held: true } } });
const planOf = (id: string, tasks: TaskView[]) => ({ id, turn_id: 'turn', title: id, status: 'active', stop_reason: null, rev: 1, revisions: [],
  steps: tasks.filter(t => t.plan?.id === id).map(t => ({ key: t.plan?.key, title: t.title, expect: '', worker: 'fake', model: null, effort: null, after: [], status: 'running', ticket_id: t.id, redo_of: null, note: null })) });

it('点开任务页或清单页，里面每件任务的新进展都算看过，别的行的点不动', async () => {
  let cleared = 0; let viaPlan = 0; let kept = 0;
  await forAll((d) => ({
    tasks: d.list(() => ({ plan: d.pick([null, 'p1', 'p1', 'p2']), events: d.int(0, 3) }), 1, 5),
    opens: d.list(() => ({ kind: d.pick(['task', 'plan', 'plan'] as const), at: d.int(0, 4), close: d.bool() }), 1, 4),
  }), async ({ tasks: specs, opens }) => {
    const tasks = specs.map((s, i) => task(i, s.plan, s.events));
    const plans = ['p1', 'p2'].filter(id => tasks.some(t => t.plan?.id === id)).map(id => planOf(id, tasks));
    const board = await world({ tasks, plans }).open();
    // 主人还没点过：有进展的每一件都亮着点。
    const lit = new Set(tasks.filter(t => t.events.length > 0).map(t => t.id));
    const dots = () => tasks.filter(t => board.workspace().fresh(t)).map(t => t.id);
    expect(dots()).toEqual([...lit]);
    for (const open of opens) {
      const one = tasks[open.at % tasks.length] as TaskView;
      const plan = plans[open.at % (plans.length || 1)];
      if (open.kind === 'plan' && plan) {
        board.workspace().nav.push({ kind: 'plan', id: plan.id }, 'tasks');
        for (const t of tasks.filter(t => t.plan?.id === plan.id)) if (lit.delete(t.id)) { cleared++; viaPlan++; }
      } else {
        board.workspace().nav.openTask(one.id);
        if (lit.delete(one.id)) cleared++;
      }
      await tick(board);
      if (open.close) { board.workspace().onClose(); await tick(board); }
      expect(dots()).toEqual(tasks.filter(t => lit.has(t.id)).map(t => t.id));
      expect(board.sidebar().signals.fresh).toBe(lit.size);
      kept += lit.size;
    }
    board.unmount();
  }, { runs: 50 });
  expect(cleared).toBeGreaterThan(50);
  expect(viaPlan).toBeGreaterThan(20);
  expect(kept).toBeGreaterThan(40);
});
