import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ConversationView, InboxItem } from '@yuan/shared';

// 没有 DOM 环境：直接调用组件得到元素树，在树里找按钮、调它的 onClick。
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useContext: () => null, useState: (v: unknown) => [typeof v === 'function' ? v() : v, () => {}] }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => 0 }));

const { toggled } = await import('../src/msg-actions.tsx');
const { QuotedText } = await import('../src/quoted-text.tsx');
const { TasksPane } = await import('../src/tasks-pane.tsx');
const { groupTasks } = await import('../src/ui-state.ts');
const { fakeOps } = await import('./fake-ops.ts');
const { waitingFor } = await import('./pane-waiting.ts');

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (n: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as ReactElement<Props>); nodes((n as ReactElement<Props>).props.children, out);nodes((n as ReactElement<Props>).props.rows as ReactNode,out); }
  return out;
};

it('点上 👍 再点 👎：只留 👎，排在最前；收回 👎 就空了', () => {
  expect(toggled(['👍'], '👎', true)).toEqual(['👎']);
  expect(toggled(['👎', '❤️'], '👍', true)).toEqual(['👍', '❤️']);
  expect(toggled(['👎'], '👎', false)).toEqual([]);
});

it('别的表情按点的先后排在评价后面，收回只去掉那一个', () => {
  expect(toggled(['👍', '❤️'], '😂', true)).toEqual(['👍', '❤️', '😂']);
  expect(toggled(['❤️', '😂'], '👍', true)).toEqual(['👍', '❤️', '😂']);
  expect(toggled(['👍', '❤️', '😂'], '❤️', false)).toEqual(['👍', '😂']);
});

it('同一个表情重复点上不会出现两份', () => {
  expect(toggled(['❤️'], '❤️', true)).toEqual(['❤️']);
});

it('回复别人那句的主人气泡：引用块是个钮，点了触发跳转；正文还是普通行', () => {
  const onQuote = vi.fn();
  const all = nodes(QuotedText({ text: '> 被回的那句\n我的回答', onQuote }));
  const quote = all.find(e => e.type === 'button');
  expect(quote?.props.children).toBe('被回的那句');
  (quote?.props.onClick as () => void)();
  expect(onQuote).toHaveBeenCalledOnce();
  expect(all.filter(e => e.type === 'button')).toHaveLength(1);
  expect(all.find(e => e.props.className === 'msg-line')?.props.children).toBe('我的回答');
});

it('没带跳转时引用块照旧是一段字，不是钮', () => {
  const all = nodes(QuotedText({ text: '> 被回的那句\n我的回答' }));
  expect(all.some(e => e.type === 'button')).toBe(false);
  expect(all.find(e => e.props.className === 'msg-quote')?.props.children).toBe('被回的那句');
});

it('没有引用的话原样返回字符串', () => {
  expect(QuotedText({ text: '就一句', onQuote: () => {} })).toBe('就一句');
});

const conv = (over: Partial<ConversationView>): ConversationView => ({ id: 'c1', kind: 'side', title: '订机票', parent: 'main', pinned: false, position: 0, status: 'idle', doing: null, last: null, task: true, ...over });
const wait = (): InboxItem => ({ id: 'w1', kind: 'wait', ref_id: null, body: {}, status: 'open', created_at: '',
  wait: { id: 'wait-1', title: '订机票', missing: '还差出发日期', asked_at: '2026-11-27T08:00:00Z', due: null, event_id: 'ev-9', ask_event_id: 'ev-8' } });

function render(taskConvs: ConversationView[], inbox: InboxItem[] = []) {
  const spies = { onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onAnswer: vi.fn(), onConv: vi.fn(), onConvDone: vi.fn(), onWait: vi.fn(), onSkills: vi.fn(), onDone: vi.fn() };
  const tree = TasksPane({ tab: 'today', grouped: groupTasks([], inbox), waiting: waitingFor(groupTasks([], inbox), taskConvs), plans: [], eventsOf: () => [], fresh: () => false, incomplete: false, taskConvs, suggestions: [], onTake: vi.fn(), onDrop: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn(), ...spies }) as ReactElement<Props>;
  const all = nodes(tree);
  // Row 是函数组件没展开：它的参数在元素属性里，按 data-row-conv 找。
  const rowOf = (id: string) => all.find(e => (e.props.attrs as Record<string, string> | undefined)?.['data-row-conv'] === id);
  const group = (key: string) => all.find(e => e.type === 'section' && e.props['data-group'] === key);
  const inGroup = (key: string, id: string) => nodes(group(key)?.props.children).includes(rowOf(id) as ReactElement<Props>);
  return { spies, all, rowOf, inGroup, group };
}

it('任务旁聊按状态归组：在跑的在进行中、没在跑的在等你', () => {
  const r = render([conv({ id: 'run', status: 'running', doing: '查航班' }), conv({ id: 'idle', status: 'idle' })]);
  expect(r.inGroup('running', 'run')).toBe(true);
  expect(r.inGroup('waiting', 'idle')).toBe(true);
  expect(r.inGroup('waiting', 'run')).toBe(false);
  expect(r.inGroup('running', 'idle')).toBe(false);
});

it('等你里的任务旁聊有收下回调（点了归档），进行中的没有', () => {
  const r = render([conv({ id: 'run', status: 'running' }), conv({ id: 'idle', status: 'idle' })]);
  expect(r.rowOf('idle')?.props.onCheck).toBeTypeOf('function');
  (r.rowOf('idle')?.props.onCheck as () => void)();
  expect(r.spies.onConvDone).toHaveBeenCalledExactlyOnceWith('idle');
  expect(r.rowOf('run')?.props.onCheck).toBeUndefined();
  (r.rowOf('run')?.props.onClick as () => void)();
  expect(r.spies.onConv).toHaveBeenCalledExactlyOnceWith('run');
});

it('没办成的任务旁聊在等你里，副行带红叉（bad）；别的不带', () => {
  const r = render([conv({ id: 'bad', status: 'failed', last: { text: '没找到航班', at: '', mine: false } }), conv({ id: 'ok', status: 'idle', last: { text: '好了', at: '', mine: false } })]);
  expect(r.inGroup('waiting', 'bad')).toBe(true);
  expect(r.rowOf('bad')?.props.bad).toBe(true);
  expect(r.rowOf('bad')?.props.sub).toBe('没找到航班');
  expect(r.rowOf('ok')?.props.bad).toBe(false);
});

it('任务旁聊算进「等你」「进行中」的数字', () => {
  const r = render([conv({ id: 'run', status: 'running' }), conv({ id: 'a', status: 'idle' }), conv({ id: 'b', status: 'failed' })]);
  expect(String(r.group('waiting')?.props['aria-label'])).toBe('待处理');expect(r.all.filter(e=>(e.props.attrs as Record<string,string>|undefined)?.['data-row-conv'] && r.inGroup('waiting',String((e.props.attrs as Record<string,string>)['data-row-conv'])))).toHaveLength(2);
  expect(r.all.filter(e=>(e.props.attrs as Record<string,string>|undefined)?.['data-row-conv'] && r.inGroup('running',String((e.props.attrs as Record<string,string>)['data-row-conv'])))).toHaveLength(1);
});

it('等你卡点「去回话」：把整条 wait 交出去，不只是 id', () => {
  const r = render([], [wait()]);
  const button = r.all.find(e => e.type === 'button' && e.props.children === '回复');
  (button?.props.onClick as () => void)();
  expect(r.spies.onAnswer).toHaveBeenCalledExactlyOnceWith(wait().wait);
});
