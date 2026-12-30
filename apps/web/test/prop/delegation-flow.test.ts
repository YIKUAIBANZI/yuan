import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import type { DelegationView, SteerView, TaskView } from '@yuan/shared';
import { TaskStrip } from '../../src/task-thread.tsx';
import { forAll } from '../../../core/test/prop/kit.ts';
import { fakeOps } from '../fake-ops.ts';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

test('代答记录按发生时间夹在补充之间，收没收口都不钉在底部', async () => {
  let between = 0; let unanswered = 0;
  await forAll((d) => d.list((x) => ({ kind: x.pick(['steer', 'delegation'] as const), minute: x.int(0, 500), status: x.pick(['pending', 'answered', 'escalated'] as const), closed: x.bool() }), 2, 7), (drawn) => {
    const lines = drawn.filter((l, i) => drawn.findIndex((o) => o.minute === l.minute) === i).map((l, i) => ({ ...l, key: `k${i}` }));
    const delegations: DelegationView[] = lines.filter((l) => l.kind === 'delegation').map((l) => ({ id: l.key, op_id: l.key, ticket_id: 't', assignment_id: 'a', question: '问', answer: l.status === 'answered' ? '答' : null, basis: null,
      status: l.status, superseded: false, closed: l.status === 'escalated' && l.closed, created_at: at(l.minute), answered_at: null, overturned_at: null }) as DelegationView).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const steers = lines.filter((l) => l.kind === 'steer').map((l) => ({ id: l.key, text: `补话${l.key}.`, status: 'recorded', created_at: at(l.minute), wording: '' }) as SteerView).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const task: TaskView = { id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: 'task', worker: 'fake', branch: null, baseline: null, status: 'completed', ticket_status: 'waiting_user', outcome: null, accepted_at: null, branch_discarded_at: null, steers, delegations, events: [], wording: { recorded: '', delivered: null, confirmed: null } };
    const html = renderToStaticMarkup(createElement(TaskStrip, { task, events: [], read: async () => new Response('{}'), changed: () => {}, ops: fakeOps() }));
    const shown = [...html.matchAll(/data-delegation="(k\d+)"|补话(k\d+)\./g)].map((m) => m[1] ?? m[2]);
    const want = [...lines].sort((a, b) => a.minute - b.minute);
    expect(shown).toEqual(want.map((l) => l.key));
    const steerAt = want.map((l, i) => l.kind === 'steer' ? i : -1).filter((i) => i >= 0);
    for (const [i, l] of want.entries()) if (l.kind === 'delegation' && steerAt.some((s) => s > i)) { between++; if (l.status === 'escalated' && !l.closed) unanswered++; }
  }, { runs: 100 });
  expect(between).toBeGreaterThan(80);
  expect(unanswered).toBeGreaterThan(10);
});
