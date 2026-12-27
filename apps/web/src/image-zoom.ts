// 预览里的图：触控板捏合只放大这张图，不动整个看板。放大后在框里滚着看。
import { useEffect } from 'react';
import type { RefObject } from 'react';

const MAX = 6;
// Chromium 把捏合报成按着 ctrl 的滚轮，一格大约这么多。
const WHEEL = 0.01;
/** WebKit 自己的捏合事件，标准类型里没有。scale 从这一下捏合开始累计。 */
type Pinch = Event & { scale: number; clientX: number; clientY: number };

export function useImageZoom(box: RefObject<HTMLElement | null>, on: boolean) {
  useEffect(() => {
    const el = box.current;
    if (!on || !el) return;
    let zoom = 1;
    let from = 1;
    const to = (wanted: number, x: number, y: number) => {
      const img = el.querySelector<HTMLImageElement>('.preview-image');
      const next = Math.min(Math.max(wanted, 1), MAX);
      if (!img || img.naturalWidth === 0 || next === zoom) return;
      const was = img.getBoundingClientRect();
      zoom = next;
      img.style.setProperty('--natural', `${img.naturalWidth}px`);
      img.style.setProperty('--zoom', String(zoom));
      img.toggleAttribute('data-zoomed', zoom > 1);
      // 手指底下那一点留在原地。
      const now = img.getBoundingClientRect();
      el.scrollLeft += now.left + (x - was.left) / was.width * now.width - x;
      el.scrollTop += now.top + (y - was.top) / was.height * now.height - y;
    };
    const onWheel = (event: WheelEvent) => { if (!event.ctrlKey) return; event.preventDefault(); to(zoom * Math.exp(-event.deltaY * WHEEL), event.clientX, event.clientY); };
    const onStart = (event: Event) => { event.preventDefault(); from = zoom; };
    const onPinch = (event: Event) => { event.preventDefault(); const p = event as Pinch; to(from * p.scale, p.clientX, p.clientY); };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('gesturestart', onStart);
    el.addEventListener('gesturechange', onPinch);
    return () => { el.removeEventListener('wheel', onWheel); el.removeEventListener('gesturestart', onStart); el.removeEventListener('gesturechange', onPinch); };
  }, [box, on]);
}
