import { afterEach, expect, it, vi } from 'vitest';

// 照 React 的次序：同一次渲染里 layout 副作用全在普通副作用前面跑。
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks, fakeUseEffect, hookState } = await import('../intro-hooks.ts');
  const hooks = fakeHooks(actual);
  const layout = new WeakSet<() => void>();
  return { ...actual, ...hooks, useLayoutEffect: (fn: () => unknown, deps?: unknown[]) => {
    const before = hookState.effects.length;
    fakeUseEffect(fn, deps);
    if (hookState.effects.length === before) return;
    const added = hookState.effects.pop() as () => void;
    layout.add(added);
    const at = hookState.effects.findIndex(e => !layout.has(e));
    hookState.effects.splice(at < 0 ? hookState.effects.length : at, 0, added);
  } };
});
vi.mock('../../src/use-gutter.ts', () => ({ useGutter: () => {} }));
vi.mock('../../src/hold-place.ts', async original => ({ ...await original<typeof import('../../src/hold-place.ts')>(), useHoldPlace: () => {} }));
import { useChat, useChatLog } from '../../src/board/use-chat.ts';
import { renderHook } from '../intro-harness.ts';
import { forAll } from '../../../core/test/prop/kit.ts';

afterEach(() => vi.unstubAllGlobals());

it('元的话开始被看着时，对话已经滚到这次渲染该停的位置', async () => {
  let observed = 0; let grown = 0;
  await forAll((d) => d.list(() => ({ count: d.int(1, 4), dir: d.pick(['newer', 'newer', 'older'] as const), height: d.int(40, 900) }), 1, 8), async (batches) => {
    type Msg = { event_id: string; actor: string; text: string; device_seq: number; turn_id: string; height: number };
    let messages: Msg[] = [];
    const bad: string[] = [];
    const log = { scrollTop: 0, clientHeight: 500,
      get scrollHeight() { return messages.reduce((sum, m) => sum + m.height, 0); },
      querySelectorAll: () => messages.map(m => ({ dataset: { viewTurn: m.turn_id } })), querySelector: () => null, contains: () => false };
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, getElementById: () => null });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('IntersectionObserver', class {
      observe() { observed++; if (log.scrollTop !== log.scrollHeight) bad.push(`${log.scrollTop}/${log.scrollHeight}`); }
      unobserve() {} disconnect() {}
    });
    const read = async () => new Response('{}', { status: 404 });
    const box = renderHook(() => { const chat = useChat(read); useChatLog(read, chat, []); return chat; });
    box.result.logRef.current = log as never;
    let seq = 1000; let low = 1000; let id = 0;
    for (const { count, dir, height } of batches) {
      const more: Msg[] = Array.from({ length: count }, () => { const n = dir === 'older' ? --low : ++seq; id++; return { event_id: `e${id}`, actor: 'yuan', text: 't', device_seq: n, turn_id: `turn-${Math.random()}`, height }; });
      messages = [...messages, ...more].sort((a, b) => a.device_seq - b.device_seq);
      if (messages.length > count) grown++;
      box.result.dispatch({ type: 'latest', snapshot: { messages, notes: {}, pending: [], status: 'idle' } as never });
      box.redraw();
      await Promise.resolve();
    }
    box.unmount();
    expect(bad).toEqual([]);
  }, { runs: 100 });
  expect(observed).toBeGreaterThan(500);
  expect(grown).toBeGreaterThan(100);
});
