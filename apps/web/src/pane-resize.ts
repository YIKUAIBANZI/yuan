import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

// 拖过最窄再往里拉这么多就收起，和 Finder、Claude 的侧栏一样。方向键一下挪多少。
const SNAP = 80;
const STEP = 24;

export type Pane = {
  /** 看板根上的哪个变量管这一栏的宽度。 */
  prop: '--side-width' | '--ws-width';
  /** 把手在这一栏的哪一边：左栏在右边，右栏在左边。 */
  edge: 'left' | 'right';
  min: number;
  /** 按下那一刻算：给对话留够位置后最宽能到多少。 */
  max: () => number;
  /** 写到变量里的值：右栏还要按窗口再压一道上限。 */
  css: (width: number) => string;
  set: (width: number) => void;
  collapse: () => void;
};

const clamp = (w: number, p: Pane) => Math.round(Math.min(Math.max(w, p.min), Math.max(p.min, p.max())));

/** 按住把手拖宽度。拖的时候直接改看板上的变量，松手才进状态，不然每一帧都重画整个看板。 */
export function startResize(event: ReactPointerEvent<HTMLElement>, board: HTMLElement | null, p: Pane) {
  if (board === null || event.button !== 0) return;
  const handle = event.currentTarget;
  const pane = handle.parentElement as HTMLElement;
  const start = pane.offsetWidth;
  const top = Math.max(p.min, p.max());
  // 收起时把变量还原成按下前的样子：React 只在值变了才重写 style，留着拖到一半的值会一直挂着。
  const before = board.style.getPropertyValue(p.prop);
  event.preventDefault();
  // 指针抓在把手上：甩出窗口也收得到后面的事件。
  handle.setPointerCapture(event.pointerId);
  const x = event.clientX;
  let next = start;
  let snapped = false;
  const move = (e: PointerEvent) => {
    const raw = start + (p.edge === 'right' ? e.clientX - x : x - e.clientX);
    if (raw < p.min - SNAP) { snapped = true; end(); return; }
    next = Math.round(Math.min(Math.max(raw, p.min), top));
    board.style.setProperty(p.prop, p.css(next));
  };
  // 松手、系统取消手势、丢了捕获、窗口失焦都走这一个收尾，不然会卡在 data-resizing（全页禁选字）。
  // 只点没拖不算改宽度，默认宽度还跟着窗口走；记的是眼前真显示的宽度，被上限压住的那截不算。
  const end = () => {
    handle.removeEventListener('pointermove', move);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) handle.removeEventListener(type, end);
    window.removeEventListener('blur', end);
    delete board.dataset.resizing;
    if (snapped) { if (before) board.style.setProperty(p.prop, before); else board.style.removeProperty(p.prop); p.collapse(); return; }
    if (next !== start) p.set(clamp(pane.offsetWidth, p));
  };
  board.dataset.resizing = '';
  handle.addEventListener('pointermove', move);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) handle.addEventListener(type, end);
  window.addEventListener('blur', end);
}

/** 把手上按左右键：朝这一栏外面那个方向是变宽。 */
export function nudgeResize(event: KeyboardEvent<HTMLElement>, p: Pane) {
  const out = p.edge === 'right' ? 'ArrowRight' : 'ArrowLeft';
  const into = p.edge === 'right' ? 'ArrowLeft' : 'ArrowRight';
  const step = event.key === out ? STEP : event.key === into ? -STEP : 0;
  if (step === 0) return;
  event.preventDefault();
  p.set(clamp((event.currentTarget.parentElement as HTMLElement).offsetWidth + step, p));
}
