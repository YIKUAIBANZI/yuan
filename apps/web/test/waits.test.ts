import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { InboxItem, TaskView } from '@yuan/shared';

// 没有 DOM 环境：直接调用组件得到元素树，在树里找按钮、调它的 onClick。
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useContext: () => null, useState: (v: unknown) => [typeof v === 'function' ? v() : v, () => {}] }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => 0 }));

const { TasksPane } = await import('../src/tasks-pane.tsx');
const { needsYou } = await import('../src/waiting.ts');
const { floatState, floatView, groupTasks } = await import('../src/ui-state.ts');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');

const wait = (over: Partial<InboxItem> = {}): InboxItem => ({ id: 'w1', kind: 'wait', ref_id: null, body: {}, status: 'open', created_at: '',
  wait: { id: 'wait-1', title: '订机票', missing: '还差出发日期', asked_at: '2026-11-27T08:00:00Z', due: null, event_id: 'ev-9', ask_event_id: null }, ...over });
const approval = (): InboxItem => ({ id: 'a1', kind: 'approval', ref_id: null, body: {}, status: 'open', created_at: '', context: { task_title: '导出 PDF', worker: null, worktree: null, branch: null } });
const running = { id: 't', status: 'running', ticket_status: 'running' } as TaskView;

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (n: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as ReactElement<Props>); nodes((n as ReactElement<Props>).props.children, out);nodes((n as ReactElement<Props>).props.rows as ReactNode,out); }
  return out;
};
const text = (n: ReactNode): string => Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' && 'props' in n ? text((n as ReactElement<Props>).props.children) : typeof n === 'string' || typeof n === 'number' ? String(n) : '';

function render(inbox: InboxItem[], skills = 0, tasks: TaskView[] = []) {
  const spies = { onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onAnswer: vi.fn(), onConv: vi.fn(), onConvDone: vi.fn(), onWait: vi.fn(), onSkills: vi.fn(), onDone: vi.fn() };
  const tree = TasksPane({ tab: 'today', grouped: groupTasks(tasks, inbox), waiting: waitingFor(groupTasks(tasks, inbox), [], skills), plans: [], eventsOf: () => [{ id: 1, assignment_id: 'a', kind: 'thought', payload: '{}', at: new Date(0).toISOString() }], fresh: () => false, incomplete: false, taskConvs: [], suggestions: [], onTake: vi.fn(), onDrop: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn(), ...spies }) as ReactElement<Props>;
  const all = nodes(tree);
  const click = (el: ReactElement<Props> | undefined) => (el?.props.onClick as () => void)();
  // Row 是函数组件，没展开：行的 data-* 在它的 attrs 属性里，标题、副行在 title、sub 里。
  const rows = () => all.flatMap(e => e.props.attrs ? [e.props.attrs as Record<string, string>] : []);
  return { spies, all, rows, click, button: (label: string) => all.find(e => e.type === 'button' && text(e) === label) };
}

it('等回话的事：卡上标题和缺什么都在，点「去回话」回到那句话，不当普通待办处理', () => {
  const r = render([wait()]);
  expect(text(r.all.find(e => e.props.className === 'task-card-title'))).toBe('订机票');
  expect(text(r.all.find(e => e.props.className === 'task-card-sub'))).toBe('还差出发日期');
  expect(r.rows().some(e => e['data-inbox-kind'] === 'wait')).toBe(false);
  r.click(r.button('回复'));
  expect(r.spies.onAnswer).toHaveBeenCalledExactlyOnceWith(wait().wait);
  expect(r.spies.onItem).not.toHaveBeenCalled();
});

it('有期限的等回话：卡上第二行写「缺什么 · MM-DD 前」', () => {
  const r = render([wait({ wait: { id: 'wait-1', title: '订机票', missing: '还差出发日期', asked_at: '2026-11-27T08:00:00Z', due: '2026-12-05', event_id: 'ev-9', ask_event_id: null } })]);
  expect(text(r.all.find(e => e.props.className === 'task-card-sub'))).toBe('还差出发日期 · 12-05 前');
});

it('元提了技能没定：等你里多一行「技能提议」，点了交给 onSkills，算进数字', () => {
  const r = render([], 2);
  const row = r.all.find(e => (e.props.attrs as Record<string, string> | undefined)?.['data-row-skills'] !== undefined);
  expect(row?.props.title).toBe('技能提议');
  expect(row?.props.sub).toBe('2 个');
  r.click(row);
  expect(r.spies.onSkills).toHaveBeenCalledOnce();
  expect(text(r.all.find(e => e.props['data-group'] === 'waiting')).startsWith('待处理1')).toBe(true);
  expect(render([], 0).rows().some(a => a['data-row-skills'] !== undefined)).toBe(false);
});

it('先放着、不做了各交给 core 一次', () => {
  const r = render([wait()]);
  r.click(r.button('稍后处理'));
  expect(r.spies.onWait).toHaveBeenCalledExactlyOnceWith('wait-1', 'later');
  r.click(r.button('取消事项'));
  expect(r.spies.onWait).toHaveBeenCalledTimes(2);
  expect(r.spies.onWait).toHaveBeenLastCalledWith('wait-1', 'drop');
});

it('和审批卡并排：卡和行都在，「等你」数字是 2', () => {
  const r = render([wait(), approval()]);
  expect(r.all.some(e => e.props['data-wait'] === 'wait-1')).toBe(true);
  expect(r.all.some(e => e.props.title === '导出 PDF')).toBe(true);
  expect(r.rows().some(a => a['data-inbox-kind'] === 'approval')).toBe(true);
  expect(text(r.all.find(e => e.props['data-group'] === 'waiting')).startsWith('待处理2')).toBe(true);
});

it('needsYou：一件等回话的事说「待回复」，再加一件说件数', () => {
  const said = (inbox: InboxItem[]) => needsYou(waitingFor(groupTasks([], inbox)).list);
  expect(said([wait()])).toBe('待回复');
  expect(said([wait(), approval()])).toBe('2 件事待处理');
});

it('groupTasks：等回话的事没有任务归属，进 loose，浮窗是 need', () => {
  const inbox = [wait()];
  expect(groupTasks([running], inbox).loose.map(i => i.id)).toEqual(['w1']);
  const needs = needsYou(waitingFor(groupTasks([running], inbox)).list);
  expect(floatView(needs, null, floatState({ tasks: [running], thinking: false }), 0).state).toBe('need');
});

const doneTask = (over: Partial<TaskView> = {}) => ({ id: 'd', title: '导出 PDF', status: 'completed', ticket_status: 'ended', outcome: 'done', accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], wording: { recorded: '', delivered: null, confirmed: null }, ...over }) as unknown as TaskView;

it('做完了没标完成的任务：行首有空勾，点它交给 onDone、不打开任务；已完成的收进「已结束」折叠、没有空勾', () => {
  const r = render([], 0, [doneTask()]);
  const check = r.all.find(e => e.props.onCheck);
  expect(check?.props.sub).toBe('已交付');
  (check?.props.onCheck as () => void)();
  expect(r.spies.onDone).toHaveBeenCalledExactlyOnceWith('d');
  expect(r.spies.onTask).not.toHaveBeenCalled();
  const accepted = render([], 0, [doneTask({ accepted_at: '2026-11-08T00:00:00Z' })]);
  expect(accepted.all.some(e => e.props.onCheck)).toBe(false);
  expect(accepted.all.some(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-task'])).toBe(false);
  expect(text(accepted.all.find(e => e.props['data-fold'] === 'settled'))).toBe('已结束1');
});
