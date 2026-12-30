import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { ConnectorPage } from '../../src/settings/connector-page.tsx';
import type { SettingsContext } from '../../src/settings/sheet.tsx';
import { mount, nodes, text } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';
import { json } from './board-kit.ts';

beforeEach(() => { vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout() {} }); });
afterEach(() => vi.unstubAllGlobals());

const MODES = [{ id: 'direct', label: '允许' }, { id: 'ask', label: '每次询问' }, { id: 'off', label: '停用' }];

it('锁住的工具那把锁不是钮，任何能点的格子都不会让锁住的工具改成直接允许', async () => {
  let locked = 0; let clicked = 0; let allLocked = 0;
  await forAll(d => d.list(() => ({ locked: d.bool(), readOnly: d.bool(), mode: d.pick(['ask', 'off', 'direct'] as const) }), 1, 8), async raw => {
    const tools = raw.map((t, i) => ({ name: `t${i}`, title: `工具${i}`, readOnly: t.readOnly, ...t.locked && { locked: true }, mode: t.locked && t.mode === 'direct' ? 'ask' : t.mode }));
    const sent: { tools: string[]; mode: string }[] = [];
    const read = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') { sent.push(JSON.parse(String(init.body)) as never); return new Response(null, { status: 204 }); }
      return json(path.endsWith('/search') ? { providers: [] } : { servers: [{ name: 's', label: 'S', via: 'x', state: 'on', tools }], catalog: [], modes: MODES });
    });
    const page = mount(ConnectorPage as never, { ctx: { read, stamp: 0 } as unknown as SettingsContext, page: 's', nav: { push() {}, swap() {}, back() {}, land() {} } } as never);
    await page.settle();
    // 多于八个时分组是收着的，先摊开。
    for (const fold of nodes(page.tree).filter(e => e.props.className === 'tools-fold' && !e.props['aria-expanded'])) (fold.props.onClick as () => void)();
    const rows = nodes(page.tree).filter(e => e.type === 'li' && e.props.className === 'tool');
    expect(rows.length).toBe(tools.length);
    for (const row of rows) {
      const tool = tools.find(t => t.name === row.props['data-tool']) as (typeof tools)[number];
      const inside = nodes(row);
      const lock = inside.filter(e => e.props.className === 'tool-lock');
      expect(lock.length).toBe(tool.locked ? 1 : 0);
      for (const mark of lock) {
        locked++;
        for (const node of nodes(mark)) { expect(node.type).not.toBe('button'); expect(node.props.role).not.toBe('button'); expect(node.props.tabIndex).toBeUndefined(); expect(node.props.onClick).toBeUndefined(); }
      }
      const buttons = inside.filter(e => e.type === 'button');
      expect(buttons.length).toBe(tool.locked ? 2 : 3);
      for (const b of buttons) expect(b.props.disabled).not.toBe(true);
    }
    const groups = nodes(page.tree).filter(e => e.props.className === 'set-card tools');
    for (const group of groups) {
      const members = tools.filter(t => (group.props['data-tools'] === 'read') === t.readOnly);
      const head = nodes(group).find(e => e.props.className === 'tools-head');
      const offered = nodes(head).filter(e => e.type === 'button' && e.props['data-key'] !== undefined).map(e => text(e));
      if (members.every(t => t.locked)) { allLocked++; expect(offered).not.toContain('允许'); }
    }
    for (const row of rows) for (const b of nodes(row).filter(e => e.type === 'button')) {
      (b.props.onClick as () => void)(); clicked++;
    }
    await page.settle();
    for (const put of sent) if (put.mode === 'direct') expect(put.tools.filter(n => tools.find(t => t.name === n)?.locked)).toEqual([]);
    expect(sent.length).toBe(rows.reduce((n, r) => n + nodes(r).filter(e => e.type === 'button').length, 0));
    page.unmount();
  }, { runs: 60 });
  expect(locked).toBeGreaterThan(80);
  expect(allLocked).toBeGreaterThan(10);
  expect(clicked).toBeGreaterThan(300);
});
