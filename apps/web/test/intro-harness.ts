// 没有 DOM 环境的最小渲染器：hook 换成 intro-hooks.ts 那套，函数组件逐层展开成纯元素树，点击直接调 onClick。
import { createElement, Fragment, type ReactElement, type ReactNode } from 'react';
import { hookState } from './intro-hooks.ts';

export type Props = Record<string, unknown> & { children?: ReactNode };
export type El = ReactElement<Props>;
type Fn = (props: Props) => ReactNode;

export function mount<P extends Props>(component: (p: P) => ReactNode, initial: P, options: {
  /** 这些组件不展开，原样留在树里（看它拿到的 props）；它们的子元素照常往下走。 */
  opaque?: unknown[];
  /** 给挂了 ref 的原生元素塞一个替身（没有 DOM）。 */
  dom?: (type: string) => unknown;
} = {}) {
  hookState.slots = new Map(); hookState.effects = [];
  const slots = hookState.slots;
  const opaque = new Set(options.opaque ?? []);
  // 展开过的组件最近一次拿到的 props：展开后树里就没有它了。
  const last = new Map<unknown, unknown>();
  let props = initial; let tree: ReactNode = null; let busy = false; let gone = false;

  const expand = (node: ReactNode, path: string): ReactNode => {
    if (Array.isArray(node)) return node.map((c, n) => expand(c, `${path}/${(c as El)?.key ?? n}`));
    if (!node || typeof node !== 'object' || !('props' in node)) return node;
    const el = node as El;
    if (el.type === Fragment) return expand(el.props.children, path);
    // 类组件（错误边界）、context 的 Provider 和点名不展开的：只往子元素里走。
    if (typeof el.type === 'function' && !opaque.has(el.type) && !(el.type as { prototype?: { isReactComponent?: unknown } }).prototype?.isReactComponent) {
      const at = `${path}>${(el.type as Fn).name}${el.key ?? ''}`;
      let slot = slots.get(at);
      if (!slot) { slot = { hooks: [], cleanups: new Map() }; slots.set(at, slot); }
      last.set(el.type, el.props);
      const saved = hookState.current; hookState.current = { slot, i: 0 };
      try { return expand((el.type as Fn)(el.props), at); } finally { hookState.current = saved; }
    }
    const ref = typeof el.type === 'string' ? el.props.ref as { current: unknown } | undefined : undefined;
    if (ref && options.dom && !ref.current) ref.current = options.dom(el.type as string);
    return el.props.children === undefined ? el : { ...el, props: { ...el.props, children: expand(el.props.children, path) } } as El;
  };
  const draw = () => {
    if (busy) return;
    busy = true;
    try {
      for (let n = 0; n < 20; n++) {
        hookState.dirty = false;
        tree = expand(createElement(component as never, props), 'root');
        // 卸载之后还能画（看迟到的结果有没有写进 state），副作用不再跑。
        const run = gone ? [] : hookState.effects; hookState.effects = []; run.forEach(f => f());
        if (!hookState.dirty) return;
      }
    } finally { busy = false; }
  };
  // 和 React 一样：同一拍里改的 state 攒到一起，拍末重画。
  let queued = false;
  hookState.changed = () => { if (queued) return; queued = true; queueMicrotask(() => { queued = false; draw(); }); };
  draw();
  // 等 fetch 的 then 链跑完。
  const settle = async () => { for (let n = 0; n < 8; n++) { await new Promise(r => setTimeout(r, 0)); draw(); } };
  return {
    get tree() { if (hookState.dirty) draw(); return tree; },
    expanded: (component: unknown) => { if (hookState.dirty) draw(); return last.get(component); },
    settle,
    setProps: (next: Partial<P>) => { props = { ...props, ...next }; draw(); },
    unmount: () => { gone = true; for (const slot of slots.values()) for (const cleanup of slot.cleanups.values()) if (typeof cleanup === 'function') cleanup(); },
  };
}

/** 单挂一个 hook：result 永远是最近一次渲染的返回值。 */
export function renderHook<T>(use: () => T) {
  let value!: T;
  const Probe = () => { value = use(); return null; };
  const host = mount(Probe, {});
  return { get result() { void host.tree; return value; }, redraw: () => host.setProps({}), unmount: host.unmount };
}

export const nodes = (n: ReactNode, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as El); nodes((n as El).props.children, out); }
  return out;
};
export const text = (n: ReactNode): string => Array.isArray(n) ? n.map(text).join('') : n && typeof n === 'object' && 'props' in n ? text((n as El).props.children) : typeof n === 'string' || typeof n === 'number' ? String(n) : '';
export const click = (el: El | undefined) => { if (!el) throw new Error('没有这个元素'); (el.props.onClick as () => void)(); };
