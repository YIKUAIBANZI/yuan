import type { ReactElement, RefObject } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hookState, type Slot } from '../intro-hooks.ts';

vi.mock('react', async importOriginal => {
  const hooks = await import('../intro-hooks.ts');
  return { ...await importOriginal<typeof import('react')>(),
    useState: hooks.fakeUseState, useEffect: hooks.fakeUseEffect,
    useRef: (current: unknown) => hooks.fakeUseState({ current })[0],
  };
});
import { Sheet } from '../../src/sheet.tsx';
import { SECTIONS, SettingsSheet, type SettingsAt, type SettingsContext } from '../../src/settings/sheet.tsx';
import { forAll } from '../../../core/test/prop/kit.ts';

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('window', { setTimeout, clearTimeout }); vi.stubGlobal('document', { documentElement: { dataset: {} }, querySelector: () => null }); hookState.effects = []; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** 浏览器的 dialog：showModal 默认把焦点给卡里第一个控件，关掉还给打开它的人。 */
function world() {
  const slot: Slot = { hooks: [], cleanups: new Map() };
  const nav = { name: '第一个分区按钮' }; const opener = { name: '打开设置的钮' };
  let active: object = opener; let open = false; let at: SettingsAt = null;
  let element: ReactElement<React.ComponentProps<'dialog'>>;
  const dialog = {
    open: false,
    showModal: () => { dialog.open = true; active = nav; },
    focus: () => { active = dialog; },
    close: () => { dialog.open = false; active = opener; },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
  };
  const draw = () => {
    const props = SettingsSheet({ open, at, onClose, ctx: {} as SettingsContext }).props as React.ComponentProps<typeof Sheet>;
    hookState.current = { slot, i: 0 };
    try { element = Sheet(props); } finally { hookState.current = null; }
    (element.props.ref as RefObject<unknown>).current = dialog;
    hookState.effects.splice(0).forEach(effect => effect());
  };
  function onClose() { open = false; draw(); }
  draw();
  return {
    dialog, nav,
    get active() { return active; },
    get tabIndex() { return element.props.tabIndex; },
    set: (next: boolean, where: SettingsAt = at) => { open = next; at = where; draw(); },
    esc: () => element.props.onCancel?.({ preventDefault() {} } as never),
    tab: () => { if (dialog.open) active = nav; },
  };
}

it('怎么打开、关掉、重开、重画，设置一打开焦点都在卡本身，不在分区按钮上', async () => {
  let fresh = 0; let reopened = 0;
  const places: SettingsAt[] = [null, ...SECTIONS.map(s => ({ section: s.id })), { section: 'models', page: 'claude' }, { section: 'access', item: 'sandbox' }];
  await forAll(d => d.list(() => ({ op: d.pick(['open', 'open', 'close', 'esc', 'rerender', 'tab', 'wait', 'wait', 'wait'] as const), at: d.pick(places), ms: d.pick([0, 300, 1000]) }), 1, 16), steps => {
    const view = world();
    let closedOnce = false;
    for (const step of steps) {
      const was = view.dialog.open; const before = view.active;
      if (step.op === 'open') view.set(true, step.at);
      else if (step.op === 'close') view.set(false);
      else if (step.op === 'esc' && was) view.esc();
      else if (step.op === 'rerender') view.set(was && view.dialog.open);
      else if (step.op === 'tab') view.tab();
      else vi.advanceTimersByTime(step.ms);
      if (!was && view.dialog.open) { fresh++; if (closedOnce) reopened++; expect(view.active).toBe(view.dialog); }
      else if (was && view.dialog.open && step.op !== 'tab') expect(view.active).toBe(before);
      if (was && !view.dialog.open) closedOnce = true;
      expect(view.tabIndex).toBe(-1);
    }
    vi.clearAllTimers();
  }, { runs: 400 });
  expect(fresh).toBeGreaterThan(150);
  expect(reopened).toBeGreaterThan(40);
});
