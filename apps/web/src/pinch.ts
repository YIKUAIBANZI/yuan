// 预览里的触控板捏合：手势折成倍数，和放大时留住手指底下那一点。不引 react，pdf.ts 那个包也用（见那里）。

// Chromium 把捏合报成按着 ctrl 的滚轮，一格大约这么多。
const WHEEL = 0.01;
/** WebKit 自己的捏合事件，标准类型里没有。scale 从这一下捏合开始累计。 */
type Pinch = Event & { scale: number; clientX: number; clientY: number };

/** 在 el 上捏合时报出该放大到几倍（1 到 max）和手指在哪；to 回 false 是这会儿放不了，倍数不算数。返回的函数停止监听。 */
export function listenPinch(el: HTMLElement, max: number, to: (zoom: number, x: number, y: number) => boolean): () => void {
  let zoom = 1;
  let from = 1;
  const ask = (wanted: number, x: number, y: number) => {
    const next = Math.min(Math.max(wanted, 1), max);
    if (next !== zoom && to(next, x, y)) zoom = next;
  };
  const onWheel = (event: WheelEvent) => { if (!event.ctrlKey) return; event.preventDefault(); ask(zoom * Math.exp(-event.deltaY * WHEEL), event.clientX, event.clientY); };
  const onStart = (event: Event) => { event.preventDefault(); from = zoom; };
  const onPinch = (event: Event) => { event.preventDefault(); const p = event as Pinch; ask(from * p.scale, p.clientX, p.clientY); };
  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('gesturestart', onStart);
  el.addEventListener('gesturechange', onPinch);
  return () => { el.removeEventListener('wheel', onWheel); el.removeEventListener('gesturestart', onStart); el.removeEventListener('gesturechange', onPinch); };
}

/** resize 改了 target 的大小后滚一下 box，手指底下那一点留在原地。 */
export function scaleAbout(box: HTMLElement, target: HTMLElement, x: number, y: number, resize: () => void): void {
  const was = target.getBoundingClientRect();
  resize();
  const now = target.getBoundingClientRect();
  box.scrollLeft += now.left + (x - was.left) / was.width * now.width - x;
  box.scrollTop += now.top + (y - was.top) / was.height * now.height - y;
}
