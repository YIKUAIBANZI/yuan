import { beforeEach, expect, it, vi } from 'vitest';
import type { PlanView } from '@yuan/shared';

const hooks = vi.hoisted(() => ({ deps: undefined as unknown[] | undefined, values: [] as unknown[], cursor: 0 }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const i = hooks.cursor++;
    if (!(i in hooks.values)) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => { hooks.values[i] = value; }];
  },
  useEffect: (effect: () => void, deps: unknown[]) => {
    if (!hooks.deps || deps.some((value, i) => !Object.is(value, hooks.deps?.[i]))) effect();
    hooks.deps = deps;
  },
}));
import { PlanPage } from '../src/plan-page.tsx';

beforeEach(() => { hooks.deps = undefined; hooks.values = []; hooks.cursor = 0; });

it('清单详情开着时工人交了活，产出当场出现，不用关掉再打开', async () => {
  const plan: PlanView = { id: 'p', title: '三步清单', status: 'active', stop_reason: null, turn_id: 't', rev: 1, revisions: [],
    steps: [{ key: 'b', title: '第二步', expect: '交 second.md', worker: 'codex', model: null, effort: null, after: ['a'], status: 'running', ticket_id: 'takeover-b', redo_of: null, note: null }] };
  const file = { id: 'file-b', ticket_id: 'takeover-b', name: 'second.md' };
  const read = vi.fn(async () => new Response(JSON.stringify({ files: read.mock.calls.length > 1 ? [file] : [] })));
  const noop = () => {};
  const render = (current: PlanView) => {
    hooks.cursor = 0;
    return PlanPage({ plan: current, name: '元', read, onBack: noop, onTask: noop, onFile: noop, onSay: noop, workerLabel: name => name });
  };
  render(plan);
  await vi.waitFor(() => expect(hooks.values[1]).toEqual([]));
  expect(read).toHaveBeenCalledTimes(1);
  const delivered: PlanView = { ...plan, steps: plan.steps.map(s => ({ ...s, status: 'judging' })) };
  render(delivered);
  await vi.waitFor(() => expect(hooks.values[1]).toEqual([file]));
  expect(read).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(render(delivered))).toContain('second.md');
});

it('交了活还没给结论的步骤写「等待<元的名字>审核」，重做过带着旧备注也一样', () => {
  const step = { key: 'a', title: '第一步', expect: '交稿', worker: null, model: null, effort: null, after: [], status: 'judging' as const, ticket_id: 't1', redo_of: 't1', note: '少了价格一栏' };
  const plan: PlanView = { id: 'p', title: '清单', status: 'active', stop_reason: null, turn_id: 't', rev: 1, revisions: [], steps: [step] };
  const noop = () => {};
  const shown = JSON.stringify(PlanPage({ plan, name: '阿元', read: vi.fn(async () => new Response('{"files":[]}')), onBack: noop, onTask: noop, onFile: noop, onSay: noop, workerLabel: name => name }));
  expect(shown).toContain('等待阿元审核');
  expect(shown).not.toContain('核实中');
  expect(shown).not.toContain('少了价格一栏');
});
