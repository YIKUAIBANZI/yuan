import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { SuggestionView, TaskView } from '@yuan/shared';

// 没有 DOM 环境：直接调用组件得到元素树；推荐行是函数组件，按需展开一层。
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useContext: () => null, useState: (v: unknown) => [typeof v === 'function' ? v() : v, () => {}] }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => 0 }));

const { TasksPane } = await import('../src/tasks-pane.tsx');
const { groupTasks } = await import('../src/ui-state.ts');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');

type Props = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Props>;
const expand = (n: ReactNode): ReactNode => {
  if (Array.isArray(n)) return n.map(expand);
  if (n && typeof n === 'object' && 'props' in n) {
    const el = n as El;
    if (typeof el.type === 'function' && el.props.suggestion !== undefined) return expand((el.type as (p: Props) => ReactNode)(el.props));
    return { ...el, props: { ...el.props, children: expand(el.props.children) } } as El;
  }
  return n;
};
const nodes = (n: ReactNode, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as El); nodes((n as El).props.children, out); }
  return out;
};
const text = (n: ReactNode): string => Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' && 'props' in n ? text((n as El).props.children) : typeof n === 'string' || typeof n === 'number' ? String(n) : '';

const sg = (id: string, over: Partial<SuggestionView> = {}): SuggestionView => ({ id, title: `事${id}`, why: `因为${id}`, ask: `帮我做${id}`, ...over });
const done = { id: 't1', title: '在跑的', status: 'running', ticket_status: 'running', worker: 'fake', report_mode: 'phase', events: [], steers: [], assignment_ids: [] } as unknown as TaskView;

function render(suggestions: SuggestionView[], over: { tab?: 'today' | 'all'; tasks?: TaskView[] } = {}) {
  const spies = { onTake: vi.fn(), onDrop: vi.fn() };
  const tree = TasksPane({ tab: over.tab ?? 'today', grouped: groupTasks(over.tasks ?? [], []), waiting: waitingFor(groupTasks(over.tasks ?? [], [])), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false, onDone: vi.fn(),
    onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onAnswer: vi.fn(), onConv: vi.fn(), onConvDone: vi.fn(), onWait: vi.fn(), onSkills: vi.fn(), taskConvs: [], suggestions, ops: fakeOps(), onStopPlan: vi.fn(), ...spies }) as El;
  const all = nodes(expand(tree));
  const group = all.filter(e => e.type === 'section' && e.props['data-group'] === 'suggest');
  const rowButton = (id: string) => all.find(e => e.type === 'button' && e.props['data-row-suggest'] === id);
  const dropButton = (id: string) => all.find(e => e.type === 'button' && e.props['data-suggest-drop'] === id);
  return { spies, all, group, rowButton, dropButton, empty: all.some(e => e.type === 'p' && text(e) === '暂无任务') };
}

it('今天页有推荐：最后一个分组，标题含「推荐」与条数，每条第一层是 title、第二层是 why 且 title 属性是完整 why', () => {
  const long = '为什么现在提'.repeat(30);
  const r = render([sg('a'), sg('b', { why: long })], { tasks: [done] });
  expect(r.group).toHaveLength(1);
  const sections = r.all.filter(e => e.type === 'section');
  expect(sections.at(-1)).toBe(r.group[0]);
  expect(sections.length).toBeGreaterThan(1);
  const titles = nodes(r.group[0]).filter(e => e.type === 'h3');
  expect(titles.map(text)).toEqual(['推荐2']);
  const row = nodes(r.rowButton('b'));
  expect(text(row.find(e => e.props.className === 'ws-row-title'))).toBe('事b');
  const sub = row.find(e => String(e.props.className).includes('ws-row-sub'));
  expect(text(sub)).toBe(long);
  expect(sub?.props.title).toBe(long);
  expect(nodes(r.group[0]).filter(e => e.type === 'li')).toHaveLength(2);
});

it('全部页不画推荐', () => {
  const r = render([sg('a')], { tab: 'all' });
  expect(r.group).toHaveLength(0);
  expect(r.rowButton('a')).toBeUndefined();
});

it('推荐为空：整组不画，连标题都没有', () => {
  const r = render([], { tasks: [done] });
  expect(r.group).toHaveLength(0);
  expect(r.all.some(e => e.type === 'h3' && text(e) === '推荐')).toBe(false);
});

it('没任务但有推荐不出现「暂无任务」；没任务也没推荐照旧出现', () => {
  expect(render([sg('a')]).empty).toBe(false);
  expect(render([]).empty).toBe(true);
});

it('小叉带 aria-label「忽略」，和行按钮并排，不是按钮套按钮', () => {
  const r = render([sg('a')]);
  const drop = r.dropButton('a');
  expect(drop?.props['aria-label']).toBe('忽略');
  const row = r.rowButton('a');
  expect(row && drop).toBeTruthy();
  expect(nodes(row?.props.children).some(e => e.type === 'button')).toBe(false);
  expect(nodes(drop?.props.children).some(e => e.type === 'button')).toBe(false);
  const li = r.all.find(e => e.type === 'li' && nodes(e.props.children).includes(row as El));
  const kids = [li?.props.children].flat().filter((c): c is El => !!c && typeof c === 'object' && 'props' in c);
  expect(kids.map(k => k.type)).toEqual(['button', 'button']);
  expect(kids[0]).toBe(row); expect(kids[1]).toBe(drop);
});

it('点行：onTake 收到这条推荐；点小叉：onDrop 收到 id，onTake 没被调', () => {
  const a = sg('a'); const b = sg('b');
  const r = render([a, b]);
  (r.rowButton('a')?.props.onClick as () => void)();
  expect(r.spies.onTake).toHaveBeenCalledExactlyOnceWith(a);
  expect(r.spies.onDrop).not.toHaveBeenCalled();
  const r2 = render([a, b]);
  (r2.dropButton('b')?.props.onClick as () => void)();
  expect(r2.spies.onDrop).toHaveBeenCalledExactlyOnceWith('b');
  expect(r2.spies.onTake).not.toHaveBeenCalled();
});
