// 预览里的图：触控板捏合只放大这张图，不动整个看板。放大后在框里滚着看。
import { useEffect } from 'react';
import type { RefObject } from 'react';
import { listenPinch, scaleAbout } from './pinch.ts';

const MAX = 6;

export function useImageZoom(box: RefObject<HTMLElement | null>, on: boolean) {
  useEffect(() => {
    const el = box.current;
    if (!on || !el) return;
    return listenPinch(el, MAX, (zoom, x, y) => {
      const img = el.querySelector<HTMLImageElement>('.preview-image');
      if (!img || img.naturalWidth === 0) return false;
      scaleAbout(el, img, x, y, () => {
        img.style.setProperty('--natural', `${img.naturalWidth}px`);
        img.style.setProperty('--zoom', String(zoom));
        img.toggleAttribute('data-zoomed', zoom > 1);
      });
      return true;
    });
  }, [box, on]);
}
