import { useEffect, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { imeKey } from './ime.ts';
import { useTrap } from './use-trap.ts';

/** 右栏的一页放大到盖住整个窗口（文件预览、任务详情、文档）。inside 是页里任一元素，focus 把焦点放进这一页写字的地方。 */
export function useZoom(inside: RefObject<HTMLElement | null>, focus: (() => void) | undefined): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [big, setBig] = useState(false);
  // 放大后盖住整页的是右栏整块（右上角那颗收起也在里面），圈的就是它。
  const layer = useRef<HTMLElement>(null);
  const land = useRef(focus);
  land.current = focus;
  useEffect(() => { layer.current = inside.current?.closest<HTMLElement>('.workspace') ?? null; }, [inside]);
  useTrap(layer, big);
  // 放大时盖住了主输入框：Esc 先缩回来；在空白处打字落进这里的输入框，不让看板把焦点挪到看不见的主输入框。
  // 看板的监听挂在 window 冒泡阶段，这里用捕获阶段先拿到。
  useEffect(() => {
    if (!big) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (imeKey(event) || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (event.key === 'Escape') {
        if (target?.closest('[popover], dialog')) return;
        event.preventDefault(); setBig(false); return;
      }
      const typing = target !== null && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
      if (!typing && (event.key.length === 1 || event.key === 'Process') && event.key !== ' ') { land.current?.(); event.stopPropagation(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [big]);
  return [big, setBig];
}
