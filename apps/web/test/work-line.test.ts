import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TaskView } from '@yuan/shared';
import { TasksPane } from '../src/tasks-pane.tsx';
import { TaskLine } from '../src/chat-parts.tsx';
import { groupTasks } from '../src/ui-state.ts';
import { fakeOps } from './fake-ops.ts';
import { waitingFor } from './pane-waiting.ts';

afterEach(() => { vi.useRealTimers(); });

const now = Date.parse('2026-12-17T03:00:00.000Z');
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const task = (activity: TaskView['activity']): TaskView => ({
  id: 't1', rev: 1, assignment_ids: ['a1'], title: '写调研', worker: 'codex', branch: null, baseline: null, status: 'running', ticket_status: 'running', outcome: null,
  accepted_at: null, branch_discarded_at: null, report_mode: 'phase', event_entry_count: 1, steers: [], delegations: [], wording: { recorded: '任务已记下', delivered: null, confirmed: '工人已开工' },
  events: [{ id: 1, assignment_id: 'a1', kind: 'tool_call', payload: JSON.stringify({ toolCallId: 'c1', title: 'ls -la' }), at: ago(2) }],
  started_at: ago(113), ...(activity && { activity }),
});
const pane = (t: TaskView) => {
  vi.useFakeTimers({ now });
  return renderToStaticMarkup(createElement(TasksPane, { tab: 'today', grouped: groupTasks([t], []), waiting: waitingFor(groupTasks([t], [])), plans: [], eventsOf: x => x.events, fresh: () => false, incomplete: false, onSkills: vi.fn(),
    taskConvs: [], onConv: vi.fn(), onConvDone: vi.fn(), suggestions: [], onTake: vi.fn(), onDrop: vi.fn(), onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(), onDone: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn() }));
};
const line = (t: TaskView) => { vi.useFakeTimers({ now }); return renderToStaticMarkup(createElement(TaskLine, { task: t, items: [], events: t.events, fresh: false, open: false, onOpen: vi.fn(), onSteer: vi.fn() })); };

it('在干活：圈转着，写在跑什么、跑了多久；总用时从开工算', () => {
  const html = pane(task({ doing: 'tool', tool: 'pnpm test', since: ago(12), last_active_at: ago(12) }));
  expect(html).toContain('data-mark="run"'); expect(html).not.toContain('data-mark="stuck"');
  expect(html).toContain('已运行 12 分钟 · pnpm test'); expect(html).toContain('1 小时');
});

it('卡住了：圈停下变暖色，说卡在哪', () => {
  const stuck = task({ doing: 'retry', upstream: '上游报错 502', times: 3, last_active_at: ago(9) });
  const html = pane(stuck);
  expect(html).toContain('data-mark="stuck"'); expect(html).not.toContain('data-mark="run"');
  expect(html).toContain('上游报错 502，第 3 次重试'); expect(html).not.toContain('ls -la');
  const chat = line(stuck);
  expect(chat).toContain('data-tone="wait"'); expect(chat).toContain('上游报错 502，第 3 次重试');
});

it('正常往前走时还是写最近一步', () => {
  expect(pane(task({ doing: 'model', last_active_at: ago(0) }))).toContain('ls -la');
  expect(line(task({ doing: 'model', last_active_at: ago(0) }))).toContain('data-tone="run"');
});
