import { afterEach, expect, it, vi } from 'vitest';
import { defaultLook, LOOK_SHAPES, MAIN_CONV, spareLook, YUAN_LOOK } from '@yuan/shared';
import { CONV_KEY, ROUTE_KEY, isRoute, readConv, type Route } from '../src/route.ts';
import { matches } from '../src/sidebar.tsx';
import { readLocal, writeLocal } from '../src/ui-state.ts';

it('没挑过头像：元是旋钮配紫，按名字认得出的给对应的形，其余同名同样', () => {
  expect(YUAN_LOOK).toEqual({ shape: 'knobs', tint: 'lilac' });
  expect(defaultLook('视频运营')).toEqual({ shape: 'shutter', tint: 'mint' });
  expect(defaultLook('codex')).toEqual({ shape: 'antenna', tint: 'sky' });
  expect(defaultLook('邮件助理')).toEqual({ shape: 'flap', tint: 'peach' });
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  for (const name of names) { expect(defaultLook(name)).toEqual(defaultLook(name)); expect(defaultLook(name)).not.toMatchObject({ tint: 'lilac' }); }
  expect(new Set(names.map(name => JSON.stringify(defaultLook(name)))).size).toBeGreaterThan(1);
});

it('整机那四种只有自己挑才有：没挑过的、到岗发的都不给', () => {
  const hover = ['screen', 'finder', 'terminal', 'pager'];
  expect(LOOK_SHAPES.slice(4)).toEqual(hover);
  for (const name of ['元', '视频运营', 'codex', '邮件助理', 'a', 'b', 'c']) { expect(hover).not.toContain(defaultLook(name).shape); expect(hover).not.toContain(spareLook(name, []).shape); }
});

it('搜索命中：不分大小写的子串', () => {
  expect(matches('导出 PDF', 'pdf')).toBe(true);
  expect(matches('导出 PDF', '导出')).toBe(true);
  expect(matches('导出 PDF', 'xls')).toBe(false);
  expect(matches('随便', '')).toBe(true);
});

const store = () => { const m = new Map<string, string>(); vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }); return m; };
afterEach(() => vi.unstubAllGlobals());

it('路由读写：写了能读回，旧值（面板、标签、页面不认识）丢掉用默认', () => {
  const m = store();
  const fallback: Route = { panel: 'tasks', tab: 'today', stack: [] };
  const route = { panel: 'profile', tab: 'all', stack: [{ kind: 'task', id: 't1' }] } as const;
  writeLocal(ROUTE_KEY, route);
  expect(readLocal(ROUTE_KEY, fallback, isRoute)).toEqual(route);
  for (const old of [{ panel: 'brain', tab: 'today', stack: [] }, { panel: 'tasks', tab: 'old', stack: [] }, { panel: 'tasks', tab: 'today', stack: [{ kind: 'gone', id: 'x' }] }, { panel: 'tasks' }, 'tasks']) {
    m.set(ROUTE_KEY, JSON.stringify(old));
    expect(readLocal(ROUTE_KEY, fallback, isRoute)).toEqual(fallback);
  }
  m.set(ROUTE_KEY, '{坏的');
  expect(readLocal(ROUTE_KEY, fallback, isRoute)).toEqual(fallback);
});

it('当前对话读写：存的是对话 id；以前存的元、工人和坏值都回到元', () => {
  const m = store();
  writeLocal(CONV_KEY, 'c-1');
  expect(readConv()).toBe('c-1');
  for (const old of [42, { worker: 'codex' }, 'yuan', '']) { m.set(CONV_KEY, JSON.stringify(old)); expect(readConv()).toBe(MAIN_CONV); }
  m.set(CONV_KEY, '{坏的');
  expect(readConv()).toBe(MAIN_CONV);
});
