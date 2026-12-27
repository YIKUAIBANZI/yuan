import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SaveResult, SaveStatus } from '../src/autosave.tsx';

const hooks = vi.hoisted(() => ({ status: 'idle' as string }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: (initial: unknown) => [initial, (v: unknown) => { hooks.status = v as string; }],
  useRef: (current: unknown) => ({ current }), useCallback: (f: unknown) => f, useEffect: () => {} }));
import { useAutosave } from '../src/autosave.tsx';

let pending: ((r: SaveResult) => void)[];
let save: ReturnType<typeof vi.fn<(text: string) => Promise<SaveResult>>>;
const status = () => hooks.status as SaveStatus;
beforeEach(() => {
  vi.useFakeTimers(); hooks.status = 'idle'; pending = [];
  vi.stubGlobal('window', { setTimeout: (f: () => void, ms: number) => setTimeout(f, ms), clearTimeout: (id: number) => clearTimeout(id) });
  save = vi.fn(() => new Promise<SaveResult>(r => { pending.push(r); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each<SaveResult>(['ok', 'conflict'])('C 存到一半选了「用别处的」(reset)：在途那次回来是 %s，之后不再存旧草稿，状态 idle', async result => {
  const a = useAutosave(save);
  a.change('v1'); await vi.advanceTimersByTimeAsync(800);
  expect(save).toHaveBeenCalledTimes(1);
  a.change('v2'); a.reset();
  pending[0]?.(result);
  await vi.advanceTimersByTimeAsync(5000);
  a.flush(); await vi.advanceTimersByTimeAsync(5000);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith('v1');
  expect(status()).toBe('idle');
});

it('C 对照：reset 之后再改 v3，最终存的是 v3，显示已保存', async () => {
  const a = useAutosave(save);
  a.change('v1'); await vi.advanceTimersByTimeAsync(800);
  a.change('v2'); a.reset(); a.change('v3');
  await vi.advanceTimersByTimeAsync(800);
  pending[0]?.('ok');
  await vi.advanceTimersByTimeAsync(0);
  expect(save.mock.calls.map(c => c[0])).toEqual(['v1', 'v3']);
  pending[1]?.('ok');
  await vi.advanceTimersByTimeAsync(0);
  expect(status()).toBe('saved');
});
