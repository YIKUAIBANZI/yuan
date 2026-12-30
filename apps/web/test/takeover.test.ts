import { afterEach, expect, it, vi } from 'vitest';
import type { TakeoverResponse, TaskTranscriptResponse, TaskView } from '@yuan/shared';

// 没有 DOM：放大要圈焦点、听键盘，这里不测它。
vi.mock('../src/use-zoom.ts', () => ({ useZoom: () => [false, () => undefined] }));
vi.mock('react', async original => {
  const hooks = await import('./intro-hooks.ts');
  return { ...await original<typeof import('react')>(), useState: hooks.fakeUseState, useContext: () => null, useEffect: hooks.fakeUseEffect, useLayoutEffect: () => {}, useId: () => 'menu',
    useRef: (current: unknown) => ({ current }) };
});
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (node: unknown) => node }));
afterEach(() => vi.unstubAllGlobals());
vi.mock('@dnd-kit/core', () => ({ DndContext: ({ children }: { children: unknown }) => children, DragOverlay: () => null, KeyboardSensor: {}, PointerSensor: {}, closestCenter: {}, useSensor: () => ({}), useSensors: () => [] }));
vi.mock('@dnd-kit/sortable', () => ({ SortableContext: ({ children }: { children: unknown }) => children, useSortable: () => ({}), verticalListSortingStrategy: {}, sortableKeyboardCoordinates: {}, arrayMove: vi.fn() }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => 0 }));

const { mount, nodes, text, click } = await import('./intro-harness.ts');
const { TaskStrip } = await import('../src/task-thread.tsx');
const { TasksPane } = await import('../src/tasks-pane.tsx');
const { groupTasks } = await import('../src/ui-state.ts');
const { PanelMore } = await import('../src/task-panel.tsx');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');
const { Avatar } = await import('../src/avatar.tsx');

// 没做成的单接着做：原票 a（codex 失败）被 b（claude-code）接手。
const base: TaskView = { id: 'a', rev: 1, report_mode: 'phase', assignment_ids: ['x'], title: '语音输入', worker: 'codex', branch: null, baseline: null,
  status: 'failed', ticket_status: 'ended', outcome: 'failed', controls: ['switch'], accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: '任务失败' } };
const failed = base;
const takenOver: TaskView = { ...base, taken_over_by: { id: 'b', worker: 'claude-code' }, controls: [] };
const successor: TaskView = { ...base, id: 'b', worker: 'claude-code', status: 'running', ticket_status: 'running', outcome: null, controls: ['pause', 'switch', 'stop'], wording: { recorded: '', delivered: null, confirmed: '工人已开工' },
  handover: { from: 'a', worker: 'codex', reason: '核实未通过：tests_prove' }, chain: ['codex', 'claude-code'] };
const label = (id: string) => ({ codex: 'Codex', 'claude-code': 'Claude Code', sub: '子 agent' })[id] ?? id;
const choices: TakeoverResponse = { worker: 'codex', reason: '核实未通过：tests_prove', options: [{ worker: 'claude-code', recommended: true, why: 'Claude Code现在能派，和 Codex 不是一家，换个路子；擅长写代码' }, { worker: 'codex', same: true }] };
const transcript: TaskTranscriptResponse = { entries: [{ kind: 'said', id: 1, at: '2026-12-12T01:00:00Z', text: 'Codex 说到一半' }, { kind: 'said', id: 9, at: '2026-12-12T02:00:01Z', text: 'Claude Code 接着说' }],
  through: 9, handovers: [{ at: '2026-12-12T02:00:00Z', from: 'a', worker: 'codex', next: 'claude-code', reason: '核实未通过：tests_prove' }] };

function detail(task: TaskView) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const read = vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined });
    const body = path.endsWith('/transcript') ? transcript : path.endsWith('/takeover') ? (init?.method === 'POST' ? { ticket_id: 'b' } : choices) : {};
    return new Response(JSON.stringify(body), { status: path.endsWith('/result') ? 409 : init?.method === 'POST' ? 202 : 200 });
  });
  const onTask = vi.fn();
  const m = mount(TaskStrip, { task, events: [], read, changed: vi.fn(), workerLabel: label, onTask, ops: fakeOps() });
  const button = (t: string) => nodes(m.tree).find(e => e.type === 'button' && text(e) === t);
  return { m, calls, onTask, button };
}

it('接手的票：标题下是接管链，对话流在换人处有一条分隔，点前半句回原票', async () => {
  const r = detail(successor); await r.m.settle();
  expect(text(nodes(r.m.tree).find(e => e.props.className === 'thread-worker'))).toBe('Codex → Claude Code');
  const flow = nodes(r.m.tree).filter(e => e.props.className === 'trail-title' || e.props.className === 'handover').map(text);
  expect(flow).toEqual(['Codex 说到一半', 'Codex 未完成（核实未通过：tests_prove）→Claude Code 接手', 'Claude Code 接着说']);
  click(r.button('Codex 未完成（核实未通过：tests_prove）'));
  expect(r.onTask).toHaveBeenCalledWith('a');
});

it('失败的票：详情里能重新执行，推荐的在最前带理由，原来那个能重试；点了交出去并跳到接手的票；⋯ 菜单里有重新执行', async () => {
  const r = detail(failed); await r.m.settle();
  const card = nodes(r.m.tree).find(e => e.props['data-takeover'] === 'a');
  expect(text(card)).toContain('Codex 未完成：核实未通过：tests_prove');
  expect(text(card)).toContain('推荐 Claude Code：Claude Code现在能派，和 Codex 不是一家');
  expect(nodes(card).filter(e => e.type === 'button').map(text)).toEqual(['Claude Code 接手', 'Codex 重试']);
  expect((r.m.expanded(PanelMore) as { actions: { label: string }[] }).actions.map(a => a.label)).toContain('重新执行');
  click(r.button('Claude Code 接手')); await r.m.settle();
  expect(r.calls.filter(c => c.method === 'POST')).toEqual([{ path: '/api/tasks/a/takeover', method: 'POST', body: { worker: 'claude-code' } }]);
  expect(r.onTask).toHaveBeenCalledWith('b');
});

it('已经被接手的票：不再出重新执行，底下一条分隔点去接手的那张', async () => {
  const r = detail(takenOver); await r.m.settle();
  expect(nodes(r.m.tree).some(e => e.props['data-takeover'] !== undefined)).toBe(false);
  expect((r.m.expanded(PanelMore) as { actions: { id: string }[] }).actions.map(a => a.id)).not.toContain('switch');
  expect(r.calls.some(c => c.path.endsWith('/takeover'))).toBe(false);
  click(r.button('Claude Code 接手'));
  expect(r.onTask).toHaveBeenCalledWith('b');
});

it('任务列表：被接手的原票不单列，接手的那张写接管链；失败的行右键点重新执行，选了工人就交出去并打开接手的票', async () => {
  vi.stubGlobal('document', { body: {}, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
  const g = groupTasks([successor, takenOver], []);
  expect([...g.running, ...g.pending, ...g.ended].map(t => t.id)).toEqual(['b']);
  const ops = { ...fakeOps({ takeover: choices, ticket: 'b' }), label };
  const pane = (tasks: TaskView[]) => mount(TasksPane, { tab: 'all', grouped: groupTasks(tasks, []), waiting: waitingFor(groupTasks(tasks, [])), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false, workerLabel: label,
    onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(), taskConvs: [], onConv: vi.fn(), onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(),
    onDone: vi.fn(), ops, onStopPlan: vi.fn(), suggestions: [], onTake: vi.fn(), onDrop: vi.fn() }, { opaque: [Avatar] });
  expect(text(pane([successor, takenOver]).tree)).toContain('Codex → Claude Code');
  const m = pane([{ ...failed, ended_at: new Date().toISOString() }]);
  const row = nodes(m.tree).find(e => e.props['data-panel-item'] === 'task:a');
  (row?.props.onContextMenu as (event: unknown) => void)({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0, target: { closest: () => null }, currentTarget: { querySelector: () => ({ focus() {} }) } });
  await m.settle();
  const redo = nodes(m.tree).find(e => e.props.role === 'menuitem' && text(e) === '重新执行');
  (redo?.props.onClick as (event: unknown) => void)({ currentTarget: {} }); await m.settle();
  const picks = nodes(m.tree).filter(e => e.props['data-choice'] !== undefined);
  expect(picks.map(e => e.props['data-choice'])).toEqual(['claude-code', 'codex']);
  click(picks[0]); await m.settle();
  expect(ops.post).toHaveBeenCalledExactlyOnceWith('/api/tasks/a/takeover', { worker: 'claude-code' });
  expect(ops.open).toHaveBeenCalledExactlyOnceWith('b');
});
