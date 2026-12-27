import { afterEach, expect, it } from 'vitest';
import type { KeyboardEvent } from 'react';
import { menuKeys } from '../src/menu.tsx';

// 测试环境没有 DOM：用最小的替身，只给 menuKeys 读的那几样。
const rig = (count: number, focused: number) => {
  const items = Array.from({ length: count }, () => ({ focused: false, focus() { items.forEach(i => { i.focused = false; }); this.focused = true; } }));
  (globalThis as { document?: unknown }).document = { activeElement: items[focused] };
  const press = (key: string) => {
    let prevented = false;
    menuKeys({ key, currentTarget: { querySelectorAll: () => items }, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent<HTMLElement>);
    return { at: items.findIndex(i => i.focused), prevented };
  };
  return press;
};
afterEach(() => { delete (globalThis as { document?: unknown }).document; });

it('菜单键盘：↓ 走到下一项，末项再 ↓ 回到第一项', () => {
  expect(rig(3, 0)('ArrowDown').at).toBe(1);
  expect(rig(3, 2)('ArrowDown').at).toBe(0);
});

it('菜单键盘：↑ 走到上一项，第一项再 ↑ 回到末项；焦点不在菜单里时 ↑ 落末项', () => {
  expect(rig(3, 1)('ArrowUp').at).toBe(0);
  expect(rig(3, 0)('ArrowUp').at).toBe(2);
  expect(rig(3, -1)('ArrowUp').at).toBe(2);
});

it('菜单键盘：Home 到第一项，End 到末项；别的键不拦', () => {
  expect(rig(4, 2)('Home').at).toBe(0);
  expect(rig(4, 1)('End').at).toBe(3);
  expect(rig(4, 1)('a')).toEqual({ at: -1, prevented: false });
});
