import { useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react';

/** 拖到哪：上区（固定的）还是下区，排第几（不算拖着的那条）。 */
export type Drop = { id: string; pinned: boolean; index: number };

/** 左栏的直连对话：拖着换次序，拖过两区的分界就是固定或放回。按下挪过几像素才算拖；
 *  指针在下区顶边以上算上区，排第几数它压过了几行的中线。拖的时候行不动，只画一条落点线。 */
export function useZoneDrag({ top, bottom, stay, lower, place }: {
  top: string[]; bottom: string[];
  /** 只能在上区里挪的（bot 的对话）。 */
  stay: string[];
  lower: RefObject<HTMLElement | null>;
  place: (id: string, pinned: boolean, index: number) => void;
}) {
  const [drop, setDrop] = useState<Drop | null>(null);
  // 拖完松手那一下浏览器还会补一个 click：吞掉，不然会顺手点进那一行。
  const dragged = useRef(false);
  const at = (id: string, y: number): Drop => {
    const pinned = stay.includes(id) || y < (lower.current?.getBoundingClientRect().top ?? Infinity);
    const rows = [...document.querySelectorAll<HTMLElement>(`[data-drop-zone="${pinned ? 'top' : 'bottom'}"] > [data-drop-id]`)].filter(el => el.dataset.dropId !== id);
    return { id, pinned, index: rows.filter(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 < y; }).length };
  };
  const rest = (pinned: boolean) => (pinned ? top : bottom).filter(x => x !== drop?.id);
  // 键盘挪完那一行可能换了一区、重新挂上：焦点追过去。
  const refocus = (id: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-conv="${CSS.escape(id)}"]`)?.focus());

  return {
    /** 拖着的这条能进下区：下区空着也要露出来接。 */
    crossing: drop !== null && !stay.includes(drop.id),
    /** 落点线画在哪一行的上沿（before）或下沿（after）。 */
    line: (id: string, pinned: boolean): 'before' | 'after' | undefined => {
      if (drop === null || drop.pinned !== pinned || id === drop.id) return undefined;
      const list = rest(pinned);
      return list[drop.index] === id ? 'before' : drop.index === list.length && list.at(-1) === id ? 'after' : undefined;
    },
    /** 这一区除了拖着的那条没别的了，线画在区里。 */
    empty: (pinned: boolean) => drop !== null && drop.pinned === pinned && rest(pinned).length === 0,
    isDragged: (id: string) => drop?.id === id,
    row: (id: string, pinned: boolean) => ({
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.button !== 0 || (event.target as Element).closest('input, .side-more, .side-fold')) return;
        dragged.current = false;
        const y0 = event.clientY;
        let live: Drop | null = null;
        // 移动和松手听整个窗口：指针甩得快会一步跨出这一行。
        const move = (e: PointerEvent) => {
          if (live === null && Math.abs(e.clientY - y0) < 5) return;
          live = at(id, e.clientY);
          setDrop(live);
        };
        const stop = () => {
          window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end);
          window.removeEventListener('pointercancel', stop); window.removeEventListener('keydown', esc);
          setDrop(null);
        };
        const end = () => { stop(); if (live === null) return; dragged.current = true; place(live.id, live.pinned, live.index); };
        const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); live = null; stop(); } };
        window.addEventListener('pointermove', move); window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', stop); window.addEventListener('keydown', esc);
      },
      onClickCapture: (event: MouseEvent) => { if (dragged.current) { dragged.current = false; event.preventDefault(); event.stopPropagation(); } },
      // 键盘：Alt 加上下键挪一格，挪过一区的头尾就进另一区。
      onKeyDown: (event: KeyboardEvent) => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        const zone = pinned ? top : bottom;
        const i = zone.indexOf(id);
        const up = event.key === 'ArrowUp';
        event.preventDefault();
        if (up && i > 0) place(id, pinned, i - 1);
        else if (!up && i < zone.length - 1) place(id, pinned, i + 1);
        else if (up && !pinned) place(id, true, top.length);
        else if (!up && pinned && !stay.includes(id)) place(id, false, 0);
        else return;
        refocus(id);
      },
    }),
  };
}
