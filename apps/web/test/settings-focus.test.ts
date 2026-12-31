import { readFileSync } from 'node:fs';
import { createElement, type ReactElement, type ReactNode, type RefObject } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hookState, type Slot } from './intro-hooks.ts';
import { nodes, text } from './intro-harness.ts';

vi.mock('react', async importOriginal => {
  const hooks = await import('./intro-hooks.ts');
  return { ...await importOriginal<typeof import('react')>(),
    useState: hooks.fakeUseState, useEffect: hooks.fakeUseEffect, useContext: (context: { _currentValue: unknown }) => context._currentValue,
    useRef: (current: unknown) => hooks.fakeUseState({ current })[0],
  };
});

import { Sheet } from '../src/sheet.tsx';
import { SECTIONS, SettingsSheet, type SettingsAt, type SettingsContext } from '../src/settings/sheet.tsx';

type DialogProps = React.ComponentProps<'dialog'>;
/** 假页面：<html> 上的记号，和现在开着的那张卡。 */
const root: { dataset: Record<string, string> } = { dataset: {} };
let shownDialog: { open: boolean } | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('document', { documentElement: root, querySelector: () => shownDialog?.open ? shownDialog : null });
  root.dataset = {}; shownDialog = null;
  hookState.effects = [];
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// 只替代浏览器原生 dialog：showModal 默认把焦点给第一个控件。
// Sheet 的 effect、ref、cancel 和 SettingsSheet 传入的配置都走真实代码。
function mount(settings: boolean, at: SettingsAt = null) {
  const slot: Slot = { hooks: [], cleanups: new Map() };
  const opener = { name: '设置入口' };
  const first = { name: settings ? SECTIONS[0]?.label : '输入框' };
  let active: object = opener;
  let open = false;
  let element: ReactElement<DialogProps>;
  const dialog = {
    open: false,
    showModal: vi.fn(() => { dialog.open = true; active = first; }),
    focus: vi.fn(() => { active = dialog; }),
    close: vi.fn(() => { dialog.open = false; active = opener; }),
    setAttribute: vi.fn(), removeAttribute: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  shownDialog = dialog;
  const onClose = vi.fn(() => { open = false; draw(); });
  function draw() {
    const props = settings
      ? SettingsSheet({ open, at, onClose, ctx: {} as SettingsContext }).props as React.ComponentProps<typeof Sheet>
      : { id: 'form', label: '表单', open, onClose, children: createElement('input') };
    hookState.current = { slot, i: 0 };
    try { element = Sheet(props); } finally { hookState.current = null; }
    (element.props.ref as RefObject<unknown>).current = dialog;
    const effects = hookState.effects.splice(0);
    effects.forEach(effect => effect());
  }
  draw();
  return {
    dialog, first, opener, onClose,
    get active() { return active; },
    get props() { return element.props; },
    open: () => { open = true; draw(); },
    rerender: draw,
    focusFirst: () => { active = first; },
  };
}

it.each([null, { section: 'models' }])('设置打开时焦点落在无焦点框的容器，不落到第一个分区按钮：%j', at => {
  const view = mount(true, at);
  expect(view.dialog.showModal).not.toHaveBeenCalled();
  view.open();
  expect(view.first.name).toBe('通用');
  expect(view.active).toBe(view.dialog);
  expect(view.props.tabIndex).toBe(-1);
  expect(view.dialog.focus).toHaveBeenCalledWith({ preventScroll: true });

  const styles = readFileSync(new URL('../src/styles/sheet.css', import.meta.url), 'utf8');
  expect(styles).toMatch(/\.sheet:focus-visible\s*\{\s*outline: none;/);
});

it('设置重渲染不抢控件焦点，关闭后重新打开仍聚焦容器', () => {
  const view = mount(true);
  view.open();
  view.focusFirst();
  view.rerender();
  expect(view.active).toBe(view.first);
  expect(view.dialog.focus).toHaveBeenCalledTimes(1);
  view.onClose();
  vi.advanceTimersByTime(260);
  view.open();
  expect(view.dialog.showModal).toHaveBeenCalledTimes(2);
  expect(view.active).toBe(view.dialog);
});

it('设置容器聚焦时仍通过原生 Esc cancel 关闭，并保留关闭动画与焦点归还', () => {
  const view = mount(true);
  view.open();
  const cancel = { preventDefault: vi.fn() };
  view.props.onCancel?.(cancel as unknown as React.SyntheticEvent<HTMLDialogElement>);
  expect(cancel.preventDefault).toHaveBeenCalledOnce();
  expect(view.onClose).toHaveBeenCalledOnce();
  expect(view.dialog.open).toBe(true);
  vi.advanceTimersByTime(260);
  expect(view.dialog.close).toHaveBeenCalledOnce();
  expect(view.active).toBe(view.opener);
});

it('卡开着时 <html> 上有记号，淡出那一段还在，真关了才拿掉', () => {
  const view = mount(false);
  expect(root.dataset).toEqual({});
  view.open();
  expect(root.dataset).toEqual({ sheet: '' });
  view.onClose();
  expect(root.dataset).toEqual({ sheet: '' });
  vi.advanceTimersByTime(260);
  expect(root.dataset).toEqual({});
});

it('其他 Sheet 默认保留原生内容聚焦，让表单继续自行聚焦输入框', () => {
  const view = mount(false);
  view.open();
  expect(view.active).toBe(view.first);
  expect(view.dialog.focus).not.toHaveBeenCalled();
  expect(view.props.tabIndex).toBeUndefined();
});

it('设置导航仍在 Tab 顺序中，沿用全局 focus-visible 焦点框', () => {
  const body = SettingsSheet({ open: true, at: { section: 'models' }, onClose: vi.fn(), ctx: {} as SettingsContext }).props.children as ReactElement;
  const renderBody = body.type as (props: unknown) => ReactNode;
  const render = (run: (props: unknown) => ReactNode, props: unknown) => {
    hookState.current = { slot: { hooks: [], cleanups: new Map() }, i: 0 };
    try { return run(props); } finally { hookState.current = null; }
  };
  // 左栏是单独一个组件，得再渲一层才看得到按钮。
  const menu = nodes(render(renderBody, body.props)).find(el => typeof el.type === 'function' && el.type.name === 'SettingsMenu') as ReactElement;
  const tree = render(menu.type as (props: unknown) => ReactNode, menu.props);
  const tabs = nodes(tree).filter(el => el.props.className === 'settings-tab');
  expect(text(tabs[0])).toBe('通用');
  expect(text(tabs.find(tab => tab.props['aria-current'] === 'page'))).toBe('模型');
  for (const tab of tabs) {
    expect(tab.type).toBe('button');
    expect(tab.props.tabIndex ?? 0).toBe(0);
    expect(tab.props.disabled).not.toBe(true);
  }
  const base = readFileSync(new URL('../src/styles/base.css', import.meta.url), 'utf8');
  expect(base).toMatch(/:focus-visible\s*\{[^}]*outline: 2px solid var\(--ring\)/);
});
