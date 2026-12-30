import { expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { InboxItem, TaskView } from '@yuan/shared';
import { TasksPane } from '../src/tasks-pane.tsx';
import { TaskStrip } from '../src/task-thread.tsx';
import { awaitingDone, groupTasks, statusOf } from '../src/ui-state.ts';
import { fakeOps } from './fake-ops.ts';
import { waitingFor } from './pane-waiting.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '接手 MCP/Gmail 修复', worker: 'fake', branch: null, baseline: null,
  status: 'completed', ticket_status: 'waiting_user', waiting_on: 'blocked', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: '任务受阻，待处理' }, ...over });
const alert = (over: Partial<InboxItem> = {}): InboxItem => ({ id: 'i', kind: 'alert', ref_id: 't', body: {}, status: 'open', created_at: '', context: { ticket_id: 't', task_title: '接手 MCP/Gmail 修复', worker: 'fake', worktree: null, branch: null }, ...over });
const recovery = (verdict?: string) => alert({ id: 'completion:a', body: { type: 'completion_failed', assignment_id: 'a', evidence: { verdict } }, recovery: { ticket_id: 't', actions: [] } });
const cases: [string, TaskView, InboxItem[], string, boolean][] = [
  ['核实未通过', task(), [recovery('fail')], '核实未通过，待查看', true],
  ['核实存疑', task(), [recovery('unknown')], '核实存疑，待查看', true],
  ['旧核实卡未带 verdict', task(), [recovery()], '核实受阻，待查看', true],
  ['无卡 blocked', task(), [], '任务受阻，待处理', false],
  ['工人已停但票尚未转 waiting_user', task({ ticket_status: 'running', waiting_on: undefined }), [], '任务受阻，待处理', false],
  ['工人状态未知', task({ status: 'unknown' }), [], '工人状态未知，待处理', false],
  ['工人失败未结单', task({ status: 'failed' }), [], '工人出错，待处理', false],
  ['额度停', task({ worker_quota: { raw: '', reset_text: null, message: '工人额度用完' }, wording: { recorded: '', delivered: null, confirmed: '工人额度用完' } }), [alert()], '工人额度用完', false],
  ['元在代答', task({ waiting_on: 'delegating' }), [], '工人提了问题，元正在处理', false],
  ['问题卡缺失', task({ waiting_on: 'question' }), [], '待回答', false],
  ['运行中有告警', task({ ticket_status: 'running', status: 'running', waiting_on: undefined }), [alert()], '有提醒，待处理', false],
  ['仓库漂移', task(), [alert({ body: [{ name: 'HEAD' }] })], '仓库有额外变化，待处理', false],
  ['清单停止', task(), [alert({ body: { type: 'plan_stopped' } })], '清单已停止，待处理', false],
  ['清单审核没结论', task(), [alert({ body: { type: 'plan_unjudged', title: '第一步', note: '审核被你停止' } })], '审核未得出结论，待处理', false],
  ['预算暂停', task(), [alert({ body: { type: 'watchdog', title: '任务超过预算' } })], '任务超过预算，待处理', false],
  ['批准后执行失败', task(), [alert({ body: { type: 'approval_exec_failed', title: '你批准的推送没执行成功' } })], '你批准的推送没执行成功，待处理', false],
  ['收尾失败', task(), [alert({ body: { type: 'worker_finish_failed', title: '工人收尾出错' } })], '工人收尾出错，待处理', false],
  ['审批卡', task(), [alert({ kind: 'approval' })], '待批准', false],
  ['问题卡', task(), [alert({ kind: 'question' })], '待回答', false],
  ['已结束仍有提醒', task({ ticket_status: 'ended', outcome: 'done', waiting_on: undefined }), [alert()], '有提醒，待处理', false],
];

it.each(cases)('%s：列表和详情说清原因，只有核实卡能标记完成', (_name, t, items, reason, accept) => {
  expect(statusOf(t, items).text).toBe(reason);
  const props: Parameters<typeof TasksPane>[0] = { tab: 'today', grouped: groupTasks([t], items), waiting: waitingFor(groupTasks([t], items)), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false,
    onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(), taskConvs: [], onConv: vi.fn(), onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(), onDone: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn(), suggestions: [], onTake: vi.fn(), onDrop: vi.fn() };
  const list = renderToStaticMarkup(createElement(TasksPane, props));
  const detail = renderToStaticMarkup(createElement(TaskStrip, { task: t, items, events: [], read: vi.fn(), changed: vi.fn(), ops: fakeOps() }));
  const head = detail.slice(0, detail.indexOf('</header>'));
  // 列表行的菜单只走右键，详情头留 ⋯。
  expect(list).not.toContain('aria-label="更多任务操作"');expect(head).toContain('aria-label="更多任务操作"');
  for (const html of [list, head]) {
    expect(html).toContain(reason);
    expect(html).not.toContain('待你确认');
  }
  // 列表是行首空勾，详情头是一颗勾钮；已交付没标完成的，详情头本来就给。
  expect(list.includes('class="row-mark row-check" aria-label="标记为已完成"')).toBe(accept);
  expect(/<button[^>]*aria-label="标记为已完成"/.test(head)).toBe(accept || awaitingDone(t));
});

it('渠道掉线沿用连接设置入口，审批与问题仍保留专属状态', () => {
  const channel = alert({ ref_id: 'channel:gmail' });
  expect(groupTasks([], [channel]).loose).toEqual([]);
  expect(statusOf(task(), [alert({ kind: 'approval' })]).text).toBe('待批准');
  expect(statusOf(task(), [alert({ kind: 'question' })]).text).toBe('待回答');
});


it.each([
  ['无卡', [], true],
  ['收尾告警', [alert({ body: { type: 'worker_finish_failed' } })], true],
  ['审批', [alert({ kind: 'approval' })], false],
  ['提问', [alert({ kind: 'question' })], false],
] as const)('正常结束的 blocked（%s）：服务器确认可验收时，列表和详情给标记完成入口', (_name, inbox, accept) => {
  const t = { ...task(), can_accept: true };
  const list = renderToStaticMarkup(createElement(TasksPane, { tab: 'today', grouped: groupTasks([t], inbox), waiting: waitingFor(groupTasks([t], inbox)), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false,
    onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(), taskConvs: [], onConv: vi.fn(), onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(), onDone: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn(), suggestions: [], onTake: vi.fn(), onDrop: vi.fn() }));
  const detail = renderToStaticMarkup(createElement(TaskStrip, { task: t, items: [...inbox], events: [], read: vi.fn(), changed: vi.fn(), ops: fakeOps() }));
  expect(list.includes('class="row-mark row-check" aria-label="标记为已完成"')).toBe(accept);
  expect(/<button[^>]*aria-label="标记为已完成"/.test(detail.slice(0, detail.indexOf('</header>')))).toBe(accept);
});

it.each([
  { can_accept: false },
  { can_accept: true, worker_quota: { raw: '', reset_text: null, message: '等额度' } },
  { can_accept: true, waiting_on: 'question' as const },
  { can_accept: true, waiting_on: 'delegating' as const },
])('真等待不能由核实卡绕过：%j', over => {
  const t = { ...task(), ...over };
  const detail = renderToStaticMarkup(createElement(TaskStrip, { task: t, items: [recovery()], events: [], read: vi.fn(), changed: vi.fn(), ops: fakeOps() }));
  expect(detail.slice(0, detail.indexOf('</header>'))).not.toMatch(/<button[^>]*aria-label="标记为已完成"/);
});
