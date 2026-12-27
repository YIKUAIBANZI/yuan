// 假的 hook（不只给初识页用）：每个组件一组槽，按 React 自己的规矩（调用次序）存取。单独一个文件，免得 vi.mock('react') 的工厂和渲染器互相引用。
export type Slot = { hooks: unknown[]; cleanups: Map<number, unknown> };
export const hookState = {
  slots: new Map<string, Slot>(), current: null as { slot: Slot; i: number } | null, dirty: false, effects: [] as (() => void)[],
  /** 有 state 变了：让挂着的那棵树重画。 */
  changed: () => {},
};

const same = (a: unknown[] | undefined, b: unknown[] | undefined) => !!a && !!b && a.length === b.length && a.every((v, n) => Object.is(v, b[n]));
const next = () => { const ctx = hookState.current; if (!ctx) throw new Error('hook 在组件外调用'); return { slot: ctx.slot, i: ctx.i++ }; };
const kept = <T>(init: () => T): T => { const { slot, i } = next(); if (!(i in slot.hooks)) slot.hooks[i] = init(); return slot.hooks[i] as T; };
const memo = <T>(make: () => T, deps?: unknown[]): T => {
  const { slot, i } = next();
  const prev = slot.hooks[i] as { value: T; deps?: unknown[] } | undefined;
  if (prev && same(prev.deps, deps)) return prev.value;
  const value = make(); slot.hooks[i] = { value, deps }; return value;
};
function reducer(reduce: (state: unknown, action: unknown) => unknown, init: () => unknown) {
  const cell = kept(() => {
    const c = { value: init(), reduce, set: (action: unknown) => {
      const value = c.reduce(c.value, action);
      if (Object.is(value, c.value)) return;
      c.value = value; hookState.dirty = true; hookState.changed();
    } };
    return c;
  });
  cell.reduce = reduce;
  return [cell.value, cell.set] as const;
}

export const fakeUseState = (init?: unknown) => reducer((old, v) => typeof v === 'function' ? (v as (p: unknown) => unknown)(old) : v, () => typeof init === 'function' ? (init as () => unknown)() : init);
export const fakeUseEffect = (fn: () => unknown, deps?: unknown[]) => {
  const { slot, i } = next();
  const prev = slot.hooks[i] as { deps?: unknown[] } | undefined;
  if (prev && deps && same(prev.deps, deps)) return;
  slot.hooks[i] = { deps };
  hookState.effects.push(() => { const old = slot.cleanups.get(i); if (typeof old === 'function') old(); slot.cleanups.set(i, fn()); });
};

type Hooks = Record<'useState' | 'useReducer' | 'useRef' | 'useCallback' | 'useMemo' | 'useEffect' | 'useContext' | 'useId', (...args: never[]) => unknown>;
/** 给 vi.mock('react') 的整套：在渲染器里走假的，外面（renderToStaticMarkup）照走真的。没有 DOM，useLayoutEffect 一律不跑。 */
export function fakeHooks(real: object) {
  const actual = real as Hooks;
  const either = (name: keyof Hooks, fake: (...args: never[]) => unknown) => (...args: never[]) => hookState.current ? fake(...args) : actual[name](...args);
  return {
    useState: either('useState', fakeUseState),
    useReducer: either('useReducer', ((reduce: (s: unknown, a: unknown) => unknown, arg: unknown, init?: (a: unknown) => unknown) => reducer(reduce, () => init ? init(arg) : arg)) as never),
    useRef: either('useRef', ((current: unknown) => kept(() => ({ current }))) as never),
    useCallback: either('useCallback', ((fn: unknown, deps: unknown[]) => memo(() => fn, deps)) as never),
    useMemo: either('useMemo', ((make: () => unknown, deps: unknown[]) => memo(make, deps)) as never),
    useEffect: either('useEffect', fakeUseEffect as never),
    useContext: either('useContext', ((context: { _currentValue: unknown }) => context._currentValue) as never),
    useId: either('useId', (() => kept(() => `id-${Math.random().toString(36).slice(2)}`)) as never),
    useLayoutEffect: () => {},
  };
}
