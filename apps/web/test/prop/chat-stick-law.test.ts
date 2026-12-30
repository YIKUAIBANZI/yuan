import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// 版面副作用也跑：贴不贴底的「跟着走」就在里面。
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks, hookState, fakeUseEffect } = await import('../intro-hooks.ts');
  const fakes = fakeHooks(actual);
  return { ...actual, ...fakes, useLayoutEffect: (fn: () => unknown, deps?: unknown[]) => { if (hookState.current) fakeUseEffect(fn, deps); } };
});
vi.mock('../../src/hold-place.ts', () => ({ useHoldPlace() {}, REFOLD: 'x' }));
vi.mock('../../src/use-gutter.ts', () => ({ useGutter() {} }));
vi.mock('../../src/view-report.ts', () => ({ useViewReport() {} }));
import { useChatLog } from '../../src/board/use-chat.ts';
import { renderHook } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';

beforeEach(() => { vi.stubGlobal('document', { getElementById: () => null }); });
afterEach(() => vi.unstubAllGlobals());

const VIEW = 600;
/** 只有滚动要用的那几样：程序写 scrollTop 和浏览器一样被夹在范围里。 */
function scroller() {
  let top = 0;
  const log = {
    clientHeight: VIEW, scrollHeight: 2000,
    get scrollTop() { return top; },
    set scrollTop(v: number) { top = Math.max(0, Math.min(v, log.scrollHeight - VIEW)); },
    contains: () => true, scrollTo() {},
  };
  return log;
}

it('主人往上翻开以后，不管输出怎么追加，滚回底附近之前位置不被程序拉走', async () => {
  let held = 0; let back = 0; let late = 0;
  await forAll(d => d.list(() => ({ op: d.pick(['wheelUp', 'dragUp', 'grow', 'grow', 'grow', 'event', 'down'] as const), by: d.pick([2, 5, 20, 47, 48, 60, 300]) }), 1, 24), async steps => {
    const log = scroller();
    const pinnedRef = { current: true };
    let chat = { state: { messages: [], outbox: [], stream: { length: 1 }, notes: {}, live: true, older: false, newer: false }, dispatch() {}, io: {}, logRef: { current: log }, pinnedRef, known: { current: null } };
    const hook = renderHook(() => useChatLog((() => Promise.resolve(new Response('{}'))) as never, chat as never, []));
    // 事件处理完 React 马上重画：当场画掉，别拖到主人下一个动作之后。
    const wheel = (by: number) => { hook.result.onWheel({ deltaY: by, target: {} } as never); void hook.result; };
    log.scrollTop = 1e9; hook.result.onScroll(); void hook.result;
    let away = false; let pending = false;
    // 重画时程序自己挪过位置的话，浏览器接着再发一个滚动事件。
    const deliver = () => {
      pending = false;
      let at: number;
      do { at = log.scrollTop; hook.result.onScroll(); void hook.result; } while (log.scrollTop !== at);
    };
    for (const { op, by } of steps) {
      const before = log.scrollTop;
      if (op === 'wheelUp' || op === 'dragUp') {
        if (op === 'wheelUp') wheel(-by);
        log.scrollTop = before - by;
        if (log.scrollTop === before) continue;
        if (log.scrollHeight - VIEW - log.scrollTop > 1) away = true;
        // 滚轮的滚动事件下一帧才到，这中间可能先来一段输出；拖滚动条没有滚轮可听。
        if (op === 'wheelUp') pending = true; else deliver();
      } else if (op === 'grow') {
        log.scrollHeight += by;
        chat = { ...chat, state: { ...chat.state, stream: { length: chat.state.stream.length + by } } };
        hook.redraw();
        if (away) { held++; if (pending) late++; expect(log.scrollTop).toBe(before); }
        else if (log.scrollTop !== before) deliver();
      } else if (op === 'event') {
        deliver();
        if (away) expect(log.scrollTop).toBe(before);
      } else {
        if (pending) deliver();
        wheel(by); log.scrollTop = before + by;
        if (log.scrollTop === before) continue;
        deliver();
        if (away && log.scrollHeight - VIEW - log.scrollTop < 48) { away = false; back++; }
      }
      if (!away && op === 'grow' && !pending) expect(log.scrollTop).toBe(log.scrollHeight - VIEW);
    }
    hook.unmount();
  }, { runs: 500 });
  expect(held).toBeGreaterThan(500);
  expect(late).toBeGreaterThan(100);
  expect(back).toBeGreaterThan(100);
});
