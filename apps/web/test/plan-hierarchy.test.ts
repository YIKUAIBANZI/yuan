import { describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { InboxItem, PlanStepView, PlanView, TaskView } from '@yuan/shared';

const stateSlots: Record<string, unknown> = {};
let stateIdx = 0;
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useContext: () => null,
  useState: (initial: unknown) => {
    const key = String(stateIdx++);
    if (!(key in stateSlots)) stateSlots[key] = typeof initial === 'function' ? initial() : initial;
    return [stateSlots[key], (next: unknown) => {
      stateSlots[key] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateSlots[key]) : next;
    }];
  },
}));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => Date.parse('2026-12-09T10:00:00Z') }));

const { TasksPane } = await import('../src/tasks-pane.tsx');
const { awaitingDone, groupTasks, projectTaskLists } = await import('../src/ui-state.ts');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (n: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as ReactElement<Props>); nodes((n as ReactElement<Props>).props.children, out); nodes((n as ReactElement<Props>).props.rows as ReactNode,out); }
  return out;
};
const text = (n: ReactNode): string => Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' && 'props' in n ? text((n as ReactElement<Props>).props.children) : typeof n === 'string' || typeof n === 'number' ? String(n) : '';

const step = (over: Partial<PlanStepView> = {}): PlanStepView => ({
  key: 's1', title: '步骤一', expect: '完成', worker: 'claude-code', model: null, effort: null,
  after: [], status: 'pending', ticket_id: null, redo_of: null, note: null, ...over,
});

const plan = (over: Partial<PlanView> = {}): PlanView => ({
  id: 'plan-1', turn_id: 't', title: '协作设计图标', status: 'active', stop_reason: null, rev: 1,
  steps: [
    step({ key: 's1', title: '初稿', worker: 'antigravity-acp', status: 'passed', ticket_id: 'tk-1' }),
    step({ key: 's2', title: '评审并补充方向', worker: 'claude-code', status: 'running', ticket_id: 'tk-2', after: ['s1'] }),
    step({ key: 's3', title: '定稿', worker: 'antigravity-acp', status: 'pending', after: ['s2'] }),
  ],
  revisions: [{ rev: 1, reason: null, at: '2026-12-09T09:00:00Z', diff: {} }],
  ...over,
});

const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: 'tk-1', rev: 1, report_mode: 'default', assignment_ids: ['a1'], title: '任务', worker: 'claude-code',
  branch: null, baseline: null, status: 'running', ticket_status: 'running', outcome: null,
  accepted_at: null, branch_discarded_at: null, steers: [], delegations: [],
  wording: { recorded: '', delivered: null, confirmed: null },
  events: [{ id: 1, assignment_id: 'a1', kind: 'tool_use', payload: JSON.stringify({ name: 'Terminal', input: {} }), at: '2026-12-09T09:58:00Z' }],
  ...over,
}) as TaskView;

function renderPane(opts: { tasks?: TaskView[]; plans?: PlanView[]; inbox?: InboxItem[]; collapsed?: Record<string, boolean>; name?: string }) {
  for (const k of Object.keys(stateSlots)) Reflect.deleteProperty(stateSlots, k);
  if (opts.collapsed) stateSlots['0'] = { namespace:'unpaired',folds:Object.fromEntries(Object.entries(opts.collapsed).map(([id,v]) => [`plans.${id}`,v])) };
  stateIdx = 0;
  const spies = { onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onAnswer: vi.fn(), onConv: vi.fn(), onConvDone: vi.fn(), onWait: vi.fn(), onSkills: vi.fn(), onDone: vi.fn() };
  const grouped = groupTasks(opts.tasks ?? [], opts.inbox ?? []);
  const tree = TasksPane({
    tab: 'today', grouped, waiting: waitingFor(grouped), plans: opts.plans ?? [], eventsOf: t => t.events, fresh: () => false,
    incomplete: false, taskConvs: [], ...opts.name && { name: opts.name }, suggestions: [], onTake: vi.fn(), onDrop: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn(), ...spies,
  }) as ReactElement<Props>;
  return { spies, all: nodes(tree) };
}

describe('多步计划与子票层级投影', () => {
  it('进行中去重计数：1 个计划 + 它的 1 张运行子票 + 1 个独立任务 = 进行中 · 2，子票嵌套在计划下', () => {
    const p = plan();
    const t1 = task({ id: 'tk-1', title: '初稿', status: 'completed', ticket_status: 'ended', outcome: 'done', ended_at: '2026-12-09T09:30:00Z', plan: { id: p.id, key: 's1', held: true } });
    const t2 = task({ id: 'tk-2', title: '评审并补充方向', plan: { id: p.id, key: 's2', held: true } });
    const solo = task({ id: 'tk-solo', title: '修图片预览', worker: 'claude-code' });

    const { all, spies } = renderPane({ tasks: [t1, t2, solo], plans: [p] });

    // 进行中只算 2（计划 + 独立任务），不重复计子票
    const runningHeading = all.find(e => e.props['data-group'] === 'running');
    expect(text(runningHeading).startsWith('进行中2')).toBe(true);

    // 子票只出现在 .plan-live-steps 下，不再作为顶层 Row 出现
    const liveList = all.find(e => e.props.className === 'plan-live-steps');
    const liveBtns = nodes(liveList).filter(e => e.type === 'button' && e.props['data-row-task'] === 'tk-2');
    expect(liveBtns).toHaveLength(1);
    const standaloneRows = all.filter(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-task'] === 'tk-2');
    expect(standaloneRows).toHaveLength(0);

    // 点父计划进 PlanPage，点嵌套活步直达 TaskStrip
    const planBtn = all.find(e => e.type === 'button' && e.props['data-row-plan'] === p.id);
    (planBtn?.props.onClick as () => void)();
    expect(spies.onPlan).toHaveBeenCalledExactlyOnceWith(p.id);

    (liveBtns[0]?.props.onClick as () => void)();
    expect(spies.onTask).toHaveBeenCalledExactlyOnceWith('tk-2');

    // 已完成的第 1 步不作为孤儿散票掉进「今天」
    expect(all.some(e => e.props.text === '今天')).toBe(false);
  });

  it('并行 DAG 扇出与在验（judging）：同计划下多步并行只计 1 个进行中，且均挂在计划下', () => {
    const p = plan({
      steps: [
        step({ key: 's1', title: '初稿', status: 'passed', ticket_id: 'tk-1' }),
        step({ key: 's2', title: '评审初稿', status: 'running', ticket_id: 'tk-2', after: ['s1'] }),
        step({ key: 's3', title: '校验圆角', worker: 'antigravity-acp', status: 'judging', ticket_id: 'tk-3', after: ['s1'] }),
        step({ key: 's4', title: '汇总', status: 'pending', after: ['s2', 's3'] }),
      ],
    });
    const t2 = task({ id: 'tk-2', title: '评审初稿', plan: { id: p.id, key: 's2', held: true } });
    const t3 = task({ id: 'tk-3', title: '校验圆角', worker: 'antigravity-acp', status: 'completed', ticket_status: 'ended', outcome: 'done', plan: { id: p.id, key: 's3', held: true } });

    const { all } = renderPane({ tasks: [t2, t3], plans: [p] });
    expect(text(all.find(e => e.props['data-group'] === 'running')).startsWith('进行中1')).toBe(true);

    const liveSteps = all.filter(e => e.props.className === 'plan-live-step');
    expect(liveSteps).toHaveLength(2);
    expect(text(liveSteps[1])).toContain('等待元审核');
    expect(text(liveSteps[1])).not.toContain('核实中');
  });

  it('折叠父计划时隐藏子行，并把当前活步聚合进父行副标题', () => {
    const p = plan();
    const t2 = task({ id: 'tk-2', title: '评审并补充方向', plan: { id: p.id, key: 's2', held: true } });

    const { all } = renderPane({ tasks: [t2], plans: [p], collapsed: { [p.id]: true } });
    expect(all.some(e => e.props.className === 'plan-live-steps')).toBe(false);
    const planBtn = all.find(e => e.type === 'button' && e.props['data-row-plan'] === p.id);
    expect(text(planBtn)).toContain('1/3 步完成 · 正在：评审并补充方向');
  });

  it('子票触发审批进「等你」时附带父计划标题，且不在「进行中」重复挂出', () => {
    const p = plan();
    const t2 = task({ id: 'tk-2', title: '推送分支', plan: { id: p.id, key: 's2', held: true } });
    const approval: InboxItem = {
      id: 'app-1', kind: 'approval', ref_id: null, body: {}, status: 'open', created_at: '2026-12-09T09:59:00Z',
      approval: { id: 'a1', ticket_id: 'tk-2', action: 'push', detail: {}, status: 'pending', decided_at: null },
      context: { ticket_id: 'tk-2', task_title: '推送分支', worker: 'claude-code', worktree: null, branch: null },
    };

    const { all } = renderPane({ tasks: [t2], plans: [p], inbox: [approval] });
    expect(text(all.find(e => e.props['data-group'] === 'waiting')).startsWith('待处理1')).toBe(true);
    const waitRow = all.find(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-task'] === 'tk-2');
    expect(waitRow?.props.sub).toBe('协作设计图标 · 待批准');
    expect(all.some(e => e.props.className === 'plan-live-steps')).toBe(false);
  });

  it('等审核的那一步按元现在的名字说：展开的子行和折叠的父行都是', () => {
    const p = plan({ steps: [step({ key: 's1', title: '初稿', status: 'judging', ticket_id: 'tk-1' })] });
    const t1 = task({ id: 'tk-1', title: '初稿', status: 'completed', ticket_status: 'ended', outcome: 'done', plan: { id: p.id, key: 's1', held: true } });
    const open = renderPane({ tasks: [t1], plans: [p], name: '阿元' });
    expect(text(open.all.find(e => e.props.className === 'plan-live-step'))).toContain('等待阿元审核');
    const folded = renderPane({ tasks: [t1], plans: [p], name: '阿元', collapsed: { [p.id]: true } });
    expect(text(folded.all.find(e => e.type === 'button' && e.props['data-row-plan'] === p.id))).toContain('0/1 步完成 · 等待阿元审核：初稿');
  });

  it('审核没得出结论的卡进「待处理」，这一步不在「进行中」重复挂出', () => {
    const p = plan();
    const t2 = task({ id: 'tk-2', title: '评审并补充方向', status: 'completed', ticket_status: 'ended', outcome: 'done', plan: { id: p.id, key: 's2', held: true } });
    const judging = { ...p, steps: p.steps.map(s => s.key === 's2' ? { ...s, status: 'judging' as const } : s) };
    const card: InboxItem = { id: `plan:${p.id}:unjudged:w2`, kind: 'alert', ref_id: 'tk-2', status: 'open', created_at: '2026-12-09T09:59:00Z',
      body: { type: 'plan_unjudged', plan_id: p.id, key: 's2', title: '评审并补充方向', note: '已尝试两次' },
      context: { ticket_id: 'tk-2', task_title: '评审并补充方向', worker: 'claude-code', worktree: null, branch: null } };
    const { all } = renderPane({ tasks: [t2], plans: [judging], inbox: [card] });
    expect(text(all.find(e => e.props['data-group'] === 'waiting')).startsWith('待处理1')).toBe(true);
    const waitRow = all.find(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-task'] === 'tk-2');
    expect(waitRow?.props.sub).toBe('协作设计图标 · 审核未得出结论，待处理');
    expect(all.some(e => e.props.className === 'plan-live-steps')).toBe(false);
  });

  it('计划全部做完后作为整体进入「今天」：终点待勾留在外且勾选验收终点票，其余归入「已结束」且不散落子票', () => {
    const donePlan = plan({
      id: 'plan-done',
      status: 'done',
      steps: [
        step({ key: 's1', title: '初稿', status: 'passed', ticket_id: 'tk-1' }),
        step({ key: 's2', title: '定稿', status: 'passed', ticket_id: 'tk-2', after: ['s1'] }),
      ],
    });
    const t1 = task({ id: 'tk-1', title: '初稿', status: 'completed', ticket_status: 'ended', outcome: 'done', ended_at: '2026-12-09T09:10:00Z', plan: { id: donePlan.id, key: 's1', held: true } });
    const t2PendingAccept = task({ id: 'tk-2', title: '定稿', status: 'completed', ticket_status: 'ended', outcome: 'done', ended_at: '2026-12-09T09:50:00Z', plan: { id: donePlan.id, key: 's2', held: false } });

    expect(awaitingDone(t1)).toBe(false);
    expect(awaitingDone(t2PendingAccept)).toBe(true);

    // 终点待勾：计划行留在今天外层、带空勾，勾选验收 tk-2
    const unaccepted = renderPane({ tasks: [t1, t2PendingAccept], plans: [donePlan] });
    const planRow = unaccepted.all.find(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-plan'] === donePlan.id);
    expect(planRow?.props.sub).toBe('已交付 · 2/2 步');
    expect(planRow?.props.onCheck).toBeTypeOf('function');
    (planRow?.props.onCheck as () => void)();
    expect(unaccepted.spies.onDone).toHaveBeenCalledExactlyOnceWith('tk-2');
    // 散落子票不存在
    expect(unaccepted.all.some(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-task'] === 'tk-1')).toBe(false);

    // 终点已验收：整份计划折进「已结束」
    const t2Accepted = { ...t2PendingAccept, accepted_at: '2026-12-09T09:55:00Z' };
    const settled = renderPane({ tasks: [t1, t2Accepted], plans: [donePlan] });
    expect(text(settled.all.find(e => e.props['data-fold'] === 'settled'))).toBe('已结束1');
    expect(settled.all.some(e => e.props.attrs && (e.props.attrs as Record<string, string>)['data-row-plan'] === donePlan.id)).toBe(false);
  });

  it('已停下与已取消的计划区分是否折叠：异常停下留在外层，主动取消收进「已结束」', () => {
    const halted = plan({ id: 'p-halt', title: '异常停下的计划', status: 'stopped', stop_reason: 'stopped' });
    const cancelled = plan({ id: 'p-cancel', title: '主动取消的计划', status: 'stopped', stop_reason: 'cancelled' });
    const projected = projectTaskLists(groupTasks([], []), [halted, cancelled], () => []);
    expect(projected.ended.find(e => e.kind === 'plan' && e.plan.id === 'p-halt')?.settled).toBe(false);
    expect(projected.ended.find(e => e.kind === 'plan' && e.plan.id === 'p-cancel')?.settled).toBe(true);
  });
});
