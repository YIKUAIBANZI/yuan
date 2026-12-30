import { expect, it, vi } from 'vitest';
import type { InboxItem, TaskView } from '@yuan/shared';

const focus = vi.hoisted(() => vi.fn());
vi.mock('react', async original => {
  const hooks = await import('./intro-hooks.ts');
  return { ...await original<typeof import('react')>(), useState: hooks.fakeUseState, useContext: () => null, useEffect: () => {}, useLayoutEffect: () => {}, useId: () => 'menu',
    useRef: (current: unknown) => ({ current: current === null ? { focus } : current }) };
});
vi.mock('@dnd-kit/core', () => ({ DndContext: ({ children }: { children: unknown }) => children,DragOverlay: () => null,KeyboardSensor: {},PointerSensor: {},closestCenter: {},useSensor: () => ({}),useSensors: () => [] }));
vi.mock('@dnd-kit/sortable', () => ({ SortableContext: ({ children }: { children: unknown }) => children,useSortable: () => ({}),verticalListSortingStrategy: {},sortableKeyboardCoordinates: {},arrayMove: vi.fn() }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => 0 }));

const { mount, nodes, text, click } = await import('./intro-harness.ts');
const { TaskStrip, privilegedCommand } = await import('../src/task-thread.tsx');
const { TasksPane } = await import('../src/tasks-pane.tsx');
const { groupTasks } = await import('../src/ui-state.ts');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');
const task: TaskView = { id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: 'Gmail 修复', worker: 'fake', branch: null, baseline: null,
  status: 'completed', ticket_status: 'waiting_user', waiting_on: 'blocked', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: null } };
const items: InboxItem[] = [{ id: 'completion:a', kind: 'alert', ref_id: 't', body: {}, status: 'open', created_at: '', recovery: { ticket_id: 't', actions: [] } }];

function open(where: 'list' | 'detail', t = task, inbox = items) {
  const calls: { path: string; body: unknown }[] = [];
  let failure = false;
  const read = vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(failure ? { error: '卡片已变化' } : path.endsWith('/nonces') ? { nonce: 'one-use' } : {}), { status: failure ? 409 : 200 });
  });
  const changed = vi.fn(); const ops = fakeOps(); focus.mockClear();
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
  const m = where === 'detail'
    ? mount(TaskStrip, { task: t, items: inbox, events: [], read, changed, ops })
    : mount(TasksPane, { tab: 'today', grouped: groupTasks([t], inbox), waiting: waitingFor(groupTasks([t], inbox)), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false,
      onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(), taskConvs: [], onConv: vi.fn(), onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(),
      onDone: (id: string) => privilegedCommand(read, 'accepted', id, `/api/privileged/tasks/${id}/accepted`).then(changed), ops, onStopPlan: vi.fn(),
      suggestions: [], onTake: vi.fn(), onDrop: vi.fn() });
  const button = (label: string) => nodes(m.tree).find(e => e.type === 'button' && (text(e) === label || e.props['aria-label'] === label));
  // 详情头点 ⋯；列表行没有 ⋯，走右键。
  const more = async () => {
    const el = button('更多任务操作');
    if (el) (el.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left:0,bottom:0 }),focus } });
    else {
      const row = nodes(m.tree).find(e => e.props['data-panel-item']);if (!row) throw Error('没有菜单入口');
      (row.props.onContextMenu as (e: unknown) => void)({ target: { closest: () => null }, preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 0, clientY: 0, currentTarget: { querySelector: () => ({ focus }) } });
    }
    await m.settle();
  };
  return { m, calls, changed, ops, button, more, fail: () => { failure = true; } };
}

it.each(['list', 'detail'] as const)('%s：标记完成先领 nonce 再确认，成功才刷新；失败留在面板重试', async where => {
  const r = open(where); click(r.button('标记为已完成')); await r.m.settle();
  expect(r.calls).toEqual([
    { path: '/api/privileged/nonces', body: { card_kind: 'accepted', card_id: 't' } },
    { path: '/api/privileged/tasks/t/accepted', body: { nonce: 'one-use', confirm_method: 'session_nonce' } },
  ]);
  expect(r.changed).toHaveBeenCalledOnce();
  const failed = open(where); failed.fail(); click(failed.button('标记为已完成')); await failed.m.settle();
  expect(failed.changed).not.toHaveBeenCalled(); expect(text(failed.m.tree)).toContain('卡片已变化');
  expect(failed.button('标记为已完成')?.props.disabled).toBe(false);
});

const menuLabels = (r: ReturnType<typeof open>) => nodes(r.m.tree).filter(e => e.props.role === 'menuitem').map(text);

it.each(['list', 'detail'] as const)('%s：停止任务在菜单最后、标红，点了直接发停止', async where => {
  const r = open(where, { ...task, controls: ['stop'] }, []); await r.more();
  // 列表里「补充说明」打开这件任务；详情底下本来就有输入框，菜单里不重复。
  expect(menuLabels(r).includes('补充说明…')).toBe(where === 'list');
  expect(menuLabels(r).at(-1)).toBe('停止任务');
  expect(r.button('停止任务')?.props['data-danger']).toBe(true);
  click(r.button('停止任务')); await r.m.settle();
  expect(r.ops.post).toHaveBeenCalledExactlyOnceWith('/api/tasks/t/cancel');
});

it('列表菜单里的补充说明：打开这件任务', async () => {
  const r = open('list', task, []); await r.more();
  click(r.button('补充说明…')); await r.m.settle();
  expect(r.ops.say).toHaveBeenCalledExactlyOnceWith('t');
  expect(r.calls).toEqual([]);
});

it.each(['detail'] as const)('%s：有分支的已结束提醒单，丢弃先确认再走既有特权流程', async where => {
  const r = open(where, { ...task, ticket_status: 'ended', outcome: 'done', branch: 'yuan/t' }, [{ ...items[0] as InboxItem, id: 'alert', recovery: undefined,
    context: { ticket_id: 't', task_title: 'Gmail 修复', worker: 'fake', worktree: null, branch: 'yuan/t' } }]);
  await r.more();click(r.button('丢弃分支')); await r.m.settle(); expect(r.calls).toEqual([]);
  click(r.button('丢弃')); await r.m.settle();
  expect(r.calls).toEqual([
    { path: '/api/privileged/nonces', body: { card_kind: 'discard_branch', card_id: 't' } },
    { path: '/api/privileged/tasks/t/discard-branch', body: { nonce: 'one-use', confirm_method: 'session_nonce' } },
  ]);
});


it.each(['list', 'detail'] as const)('%s：没有核实卡的完成受阻单，标记完成实际走 nonce 与 accepted', async where => {
  const t = { ...task, can_accept: true };
  const r = open(where, t, []); click(r.button('标记为已完成')); await r.m.settle();
  expect(r.calls).toEqual([
    { path: '/api/privileged/nonces', body: { card_kind: 'accepted', card_id: 't' } },
    { path: '/api/privileged/tasks/t/accepted', body: { nonce: 'one-use', confirm_method: 'session_nonce' } },
  ]);
  expect(r.changed).toHaveBeenCalledOnce();
});

// 12-12 Gmail 那单的形状：waiting_on=blocked、没有审批和提问卡、工人已交活。详情头不能只剩停止。
it('完成受阻单详情：页头有标记完成和更多菜单，停止收在菜单里', async () => {
  const blocked = open('detail', { ...task, can_accept: true, controls: ['stop'] }, []);
  const labels = nodes(blocked.m.tree).filter(e => e.type === 'button').map(e => String(e.props['aria-label'] ?? text(e)));
  expect(labels).toEqual(expect.arrayContaining(['标记为已完成', '更多任务操作']));
  expect(labels).not.toContain('停止任务');
  // 服务端说还有等待项时不出标记完成。
  const waiting = open('detail', { ...task, can_accept: false, controls: ['stop'] }, []);
  expect(waiting.button('标记为已完成')).toBeUndefined();
  await waiting.more(); expect(waiting.button('停止任务')).toBeDefined();
});
