// 暂停和换工人中的任务：归进行中，不算待处理。
import { expect, it } from 'vitest';
import type { TaskView } from '@yuan/shared';
import { groupTasks, projectTaskLists, statusOf } from '../src/ui-state.ts';
import { waitingOf } from '../src/waiting.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '写调研', worker: 'codex', branch: null, baseline: null,
  status: 'stopped', ticket_status: 'waiting_user', waiting_on: 'paused', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: null }, ...over });

it('暂停的归进行中、写「已暂停」，不进待处理的数', () => {
  const grouped = groupTasks([task()], []);
  expect(grouped.running.map(t => t.id)).toEqual(['t']);
  expect(grouped.pending).toEqual([]);
  expect(statusOf(task(), []).text).toBe('已暂停');
  expect(waitingOf({ grouped, taskConvs: [], channels: [], skills: 0 }, []).list.length).toBe(0);
});

it.each<[string, Partial<TaskView>]>([
  ['正在暂停', { status: 'running', ticket_status: 'running', waiting_on: undefined, pausing: true }],
  ['正在更换工人', { status: 'running', ticket_status: 'running', waiting_on: undefined, switching_to: 'claude-code' }],
])('请求发出、还没确认时写「%s」', (word, over) => {
  expect(statusOf(task(over), [])).toMatchObject({ group: 'running', text: word });
});

it('刚停下的留在「已完成」外面，隔天才收进去', () => {
  const stopped = (hours: number) => task({ ticket_status: 'ended', waiting_on: undefined, outcome: 'cancelled', controls: ['switch'], ended_at: new Date(Date.now() - hours * 3_600_000).toISOString() });
  const settled = (t: TaskView) => projectTaskLists(groupTasks([t], []), [], () => []).ended.map(e => e.settled);
  expect(settled(stopped(1))).toEqual([false]);
  expect(settled(stopped(30))).toEqual([true]);
});
