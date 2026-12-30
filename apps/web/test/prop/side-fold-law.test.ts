import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import type { ConversationView } from '@yuan/shared';
import { BridgeRows } from '../../src/bridge-desk.tsx';
import { ChiefRow } from '../../src/chief-row.tsx';
import { QuotaPop } from '../../src/quota-pop.tsx';
import { ConvItem, SideRows } from '../../src/side-rows.tsx';
import { Sidebar } from '../../src/sidebar.tsx';
import { mount, nodes } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';
import { side } from './board-kit.ts';

beforeEach(() => {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, setTimeout: () => 0, clearTimeout() {} });
  vi.stubGlobal('document', { getElementById: () => null, addEventListener() {}, removeEventListener() {} });
});
afterEach(() => vi.unstubAllGlobals());

// 元下面两条旁聊，两个直连对话各带两条。
const PARENTS = ['main', 'x', 'y'] as const;
const convsList = (): ConversationView[] => [
  side('main', { kind: 'main' as never, parent: null }), side('x', { kind: 'agent', parent: null }), side('y', { kind: 'agent', parent: null }),
  ...PARENTS.flatMap(p => [side(`${p}-1`, { parent: p }), side(`${p}-2`, { parent: p })]),
];
const ALL = ['main', 'x', 'y', 'main-1', 'main-2', 'x-1', 'x-2', 'y-1', 'y-2'] as const;

it('一组的收起状态只被主人点它、或切到组里另一条改变，刷新和新消息都不动它', async () => {
  let stayed = 0; let opened = 0; let reloaded = 0;
  await forAll(d => ({
    start: d.pick(ALL), folded: PARENTS.filter(() => d.bool()),
    steps: d.list(() => ({ op: d.pick(['fold', 'fold', 'switch', 'switch', 'refresh', 'message'] as const), group: d.pick(PARENTS), to: d.pick(ALL) }), 1, 16),
  }), async ({ start, folded, steps }) => {
    const closed = new Set<string>(folded);
    const model = new Set<string>(folded);
    let list = convsList(); let conv: string = start;
    const convs = () => ({
      list, ready: true, agents: [], folded: (id: string) => closed.has(id),
      fold: (id: string, on: boolean) => { if (on) closed.add(id); else closed.delete(id); },
      find: (id: string) => list.find(c => c.id === id), unread: () => false,
    });
    const props = () => ({
      conv, convs: convs(), team: { count: 0, names: [] }, mode: 'open', searchAsk: 0, onToggle: null, resize: { width: null, set() {}, collapse() {}, board: { current: null }, room: () => 400 },
      avatar: 'idle', name: '元', last: null, signals: { waiting: 0, fresh: 0 }, read: () => Promise.resolve(new Response('{}')), brain: null, tasks: [], schedules: [], threads: [], channels: [],
    });
    const page = mount(Sidebar as never, props() as never, { opaque: [ChiefRow, ConvItem, SideRows, BridgeRows, QuotaPop] });
    const redraw = () => page.setProps(props() as never);
    const folder = (group: string) => {
      const row = nodes(page.tree).find(e => group === 'main' ? e.type === ChiefRow : e.type === ConvItem && (e.props.view as ConversationView).id === group);
      return row?.props.onFold as (on: boolean) => void;
    };
    redraw();
    expect([...closed].sort()).toEqual([...model].sort());
    if (model.has(start.split('-')[0] as string) && start.includes('-')) reloaded++;
    for (const step of steps) {
      if (step.op === 'fold') {
        const on = !model.has(step.group);
        folder(step.group)(on);
        if (on) model.add(step.group); else model.delete(step.group);
        if (on && conv.startsWith(`${step.group}-`)) stayed++;
      } else if (step.op === 'switch' && step.to !== conv) {
        conv = step.to;
        const [parent, sub] = conv.split('-') as [string, string?];
        if (sub && model.delete(parent)) opened++;
      } else if (step.op === 'refresh') list = convsList();
      else if (step.op === 'message') list = list.map(c => c.id === conv ? { ...c, last: { text: '新的', at: '2026-12-20T00:00:00Z' } as never } : c);
      redraw();
      // 副作用里改了的话再画一遍，看它会不会接着改。
      redraw();
      expect([...closed].sort()).toEqual([...model].sort());
    }
  }, { runs: 300 });
  expect(stayed).toBeGreaterThan(100);
  expect(opened).toBeGreaterThan(100);
  expect(reloaded).toBeGreaterThan(20);
});
