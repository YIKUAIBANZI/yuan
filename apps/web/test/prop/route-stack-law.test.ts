import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pageKey, type Page, type Route } from '../../src/route.ts';
import { workspaceNav } from '../../src/workspace.tsx';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('document', { querySelector: () => null, documentElement: { dataset: {} } });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});
afterEach(() => vi.unstubAllGlobals());

// 页的种类少、编号少，重复才撞得上。
const page = (d: Draw): Page => d.pick([
  { kind: 'task', id: 'a' }, { kind: 'task', id: 'b' }, { kind: 'file', id: 'a' }, { kind: 'file', id: 'b' }, { kind: 'plan', id: 'a' },
  { kind: 'text', name: 'SOUL.md' }, { kind: 'memory' }, { kind: 'pulse' }, { kind: 'schedule', id: 'a' }, { kind: 'bot-role', id: 'a' },
] satisfies Page[]);

it('任意打开、返回、开合之后，右栏叠着的页两两不同，刚打开的在最上面', async () => {
  let again = 0; let deep = 0;
  await forAll(d => d.list(() => ({ op: d.pick(['open', 'open', 'open', 'open', 'back', 'toggle', 'tab'] as const), page: page(d), panel: d.pick(['tasks', 'tasks', 'profile'] as const), shown: d.int(0, 3) }), 1, 20), steps => {
    let route: Route = { panel: 'tasks', tab: 'today', stack: [] }; let open = true;
    for (const step of steps) {
      // 眼前那页可以不是栈顶：上面的页数据还没读到时，画的是下面那页。
      const depth = route.stack.length - 1 - (step.shown === 3 && route.stack.length > 1 ? 1 : 0);
      const nav = workspaceNav({ route, setRoute: next => { route = next; }, open, setOpen: next => { open = next; }, depth, detail: route.stack[depth] ?? null });
      if (step.op === 'open') {
        if (open && step.panel === route.panel && route.stack.some(p => pageKey(p) === pageKey(step.page))) again++;
        nav.push(step.page, step.panel);
        expect(open).toBe(true);
        // 目标正是眼前这页时什么也不用动。
        expect(route.panel).toBe(step.panel);
        const at = route.stack.findIndex(p => pageKey(p) === pageKey(step.page));
        expect(at).toBeGreaterThanOrEqual(0);
        if (at !== route.stack.length - 1) expect(at).toBe(depth);
      } else if (step.op === 'back') nav.back();
      else if (step.op === 'toggle') nav.toggle(step.panel);
      else nav.showPanel(step.panel);
      const keys = route.stack.map(pageKey);
      expect(new Set(keys).size).toBe(keys.length);
      if (keys.length > 2) deep++;
    }
  }, { runs: 400 });
  expect(again).toBeGreaterThan(60);
  expect(deep).toBeGreaterThan(100);
});
