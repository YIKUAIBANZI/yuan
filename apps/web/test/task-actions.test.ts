// 任务菜单里有什么、先后顺序、换工人子菜单；哪些能做由 core 给的 controls 决定。
import { describe, expect, it, vi } from 'vitest';
import type { PlanView, TakeoverResponse, TaskView } from '@yuan/shared';
import { flowAction, planActions, taskActions } from '../src/task-panel-actions.ts';
import { fakeOps } from './fake-ops.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '写调研', worker: 'codex', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: null }, ...over });
const ended = { status: 'completed', ticket_status: 'ended', outcome: 'done' } as const;
const bot = { id: 'b', name: '研究员', conv: 'c' };

it.each<[string, Partial<TaskView>, boolean, string[]]>([
  ['在跑', { controls: ['pause', 'switch', 'stop'] }, false, ['暂停', '更换工人', '补充说明…', '停止任务']],
  ['暂停了', { waiting_on: 'paused', controls: ['resume', 'switch', 'stop'] }, false, ['继续', '更换工人', '补充说明…', '停止任务']],
  ['额度停下', { ticket_status: 'waiting_user', worker_quota: { raw: '', reset_text: null, message: '额度用完' }, controls: ['resume', 'switch', 'stop'] }, false, ['继续', '更换工人', '补充说明…', '停止任务']],
  ['失败结束', { status: 'failed', ticket_status: 'ended', outcome: 'failed', controls: ['switch'] }, false, ['重新执行']],
  ['交付待确认', ended, true, ['标记为已完成', '继续修改…']],
  ['已完成', { ...ended, accepted_at: '2026-12-01T00:00:00Z' }, false, ['继续修改…']],
  ['bot 票在跑', { bot, worker: '', controls: ['stop'] }, false, ['停止任务']],
  ['bot 票结束', { ...ended, bot, worker: '' }, false, []],
])('%s的任务：菜单按这个先后', (_name, over, accept, labels) => {
  const actions = taskActions(task(over), fakeOps(), accept ? vi.fn() : undefined);
  expect(actions.map(a => a.label)).toEqual(labels);
  const stop = actions.find(a => a.id === 'stop');
  if (stop) { expect(stop).toMatchObject({ danger: true, group: 'end' }); expect(actions.at(-1)).toBe(stop); }
  expect(actions.filter(a => a.danger).map(a => a.id)).toEqual(stop ? ['stop'] : []);
});

it('行尾那颗钮：在跑的暂停、停着的继续，别的没有；点了发对应的命令', async () => {
  const ops = fakeOps();
  await flowAction(task({ controls: ['pause'] }), ops)?.run?.();
  await flowAction(task({ controls: ['resume'] }), ops)?.run?.();
  expect(ops.post.mock.calls.map(c => c[0])).toEqual(['/api/tasks/t/pause', '/api/tasks/t/resume']);
  expect(flowAction(task({ controls: ['stop'] }), ops)).toBeNull();
});

it('停止任务、标记完成、补充说明各走各的回调', async () => {
  const ops = fakeOps(); const accept = vi.fn();
  const actions = taskActions(task({ controls: ['stop'] }), ops, accept);
  for (const a of actions) await a.run?.();
  expect(accept).toHaveBeenCalledOnce();
  expect(ops.say).toHaveBeenCalledExactlyOnceWith('t');
  expect(ops.post).toHaveBeenCalledExactlyOnceWith('/api/tasks/t/cancel');
});

describe('换工人子菜单', () => {
  const takeover: TakeoverResponse = { worker: 'codex', options: [{ worker: 'claude-code', recommended: true }, { worker: 'codex', same: true }, { worker: 'sub' }] };
  const choices = async (ops: ReturnType<typeof fakeOps>) => await taskActions(task({ controls: ['switch'] }), ops).find(a => a.id === 'switch')?.more?.() ?? [];

  it('推荐的标「推荐」，同一工人标「重试」，别的不标', async () => {
    const ops = fakeOps({ takeover });
    expect((await choices(ops)).map(c => [c.id, c.note])).toEqual([['claude-code', '推荐'], ['codex', '重试'], ['sub', undefined]]);
    expect(ops.read).toHaveBeenCalledExactlyOnceWith('/api/tasks/t/takeover');
  });

  it.each([['另一张票', 'next', [['next']]], ['原来这张', 't', []]])('换完是%s', async (_name, ticket, opened) => {
    const ops = fakeOps({ takeover, ticket });
    await (await choices(ops))[0]?.run();
    expect(ops.post).toHaveBeenCalledExactlyOnceWith('/api/tasks/t/takeover', { worker: 'claude-code' });
    expect(ops.open.mock.calls).toEqual(opened);
  });
});

it('清单：停着的能继续，在跑的能停（标红），做完的没有动作', async () => {
  const plan = (status: PlanView['status']) => ({ id: 'p', status }) as PlanView;
  const ops = fakeOps(); const cancel = vi.fn();
  const [resume] = planActions(plan('stopped'), ops, cancel);
  const [stop] = planActions(plan('active'), ops, cancel);
  expect([resume?.label, stop?.label, stop?.danger]).toEqual(['继续', '停止清单', true]);
  await resume?.run?.(); await stop?.run?.();
  expect(ops.post).toHaveBeenCalledExactlyOnceWith('/api/plans/p/resume');
  expect(cancel).toHaveBeenCalledOnce();
  expect(planActions(plan('done'), ops, cancel)).toEqual([]);
});
