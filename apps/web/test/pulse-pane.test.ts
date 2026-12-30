import { expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { PulseRunView, PulseView } from '@yuan/shared';

// 没有 DOM：直接调用组件得到元素树，行是函数组件，展开一层。
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useState: (v: unknown) => [v, () => {}], useEffect: () => {}, useLayoutEffect: () => {}, useRef: (current: unknown) => ({ current }) }));
vi.mock('../src/schedules-pane.tsx', () => ({ useNow: () => Date.parse('2026-12-05T10:00:00+08:00') }));

const { PulseDetail } = await import('../src/pulse-pane.tsx');

type Props = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Props>;
const expand = (n: ReactNode): ReactNode => {
  if (Array.isArray(n)) return n.map(expand);
  if (n && typeof n === 'object' && 'props' in n) {
    const el = n as El;
    if (typeof el.type === 'function') return expand((el.type as (p: Props) => ReactNode)(el.props));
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

const run = (id: number, over: Partial<PulseRunView>): PulseRunView => ({ id, at: '2026-12-05T09:00:00+08:00', kind: 'watch', title: null, outcome: 'silent', inbound_id: null, ticket_id: null, ...over });
const runs = [
  run(1, { outcome: 'sent', inbound_id: 'e1' }),
  run(2, { kind: 'do', title: '整理发票', outcome: 'silent', inbound_id: 'e2', ticket_id: 't2' }),
  run(3, {}),
  run(4, { outcome: 'failed' }),
  run(5, { kind: 'do', title: '写周报', outcome: null }),
];
const view: PulseView = { enabled: true, today: 2, max: 3, last_at: null, runs };

function render() {
  const spies = { onTask: vi.fn(), onJump: vi.fn(), onSay: vi.fn(), onBack: vi.fn(), onEnable: vi.fn(), onLook: vi.fn() };
  const tree = PulseDetail({ pulse: view, bot: null, backLabel: '返回定时', timezone: 'Asia/Shanghai', ...spies });
  const all = nodes(expand(tree));
  const row = (id: number) => { const found = all.find(e => e.props['data-pulse-run'] === id); if (!found) throw new Error('没有这一行'); return found; };
  return { spies, all, row };
}

it('每次一行，状态词对得上', () => {
  const r = render();
  const sub = (id: number) => text(nodes(r.row(id)).find(e => String(e.props.className) === 'ws-row-sub'));
  expect(sub(1)).toContain('已发送');
  expect(sub(2)).toContain('已派工');
  expect(sub(3)).toContain('无需提醒');
  expect(sub(4)).toContain('失败');
  expect(sub(5)).toContain('进行中');
  expect(text(r.row(2))).toContain('先做 · 整理发票');
});

it('只有派了活的和说了话的是按钮；没出声、没成、在做不是', () => {
  const r = render();
  expect([1, 2, 3, 4, 5].map(id => r.row(id).type)).toEqual(['button', 'button', 'div', 'div', 'div']);
  (r.row(1).props.onClick as () => void)();
  expect(r.spies.onJump).toHaveBeenCalledWith('e1');
  (r.row(2).props.onClick as () => void)();
  expect(r.spies.onTask).toHaveBeenCalledWith('t2');
});

it('头部写今天 n / max，开关的状态词是开着', () => {
  const r = render();
  expect(text(r.all.find(e => e.props.className === 'thread-sub'))).toContain('今天 2 / 3');
  expect(r.all.find(e => e.props.role === 'switch')?.props['aria-label']).toBe('已开启');
});
