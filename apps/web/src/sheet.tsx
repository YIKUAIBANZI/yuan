import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Icon } from './icon.tsx';

/** 压在整页上的一张卡：原生 dialog 的 showModal 管焦点进出和 Esc；点卡外面关。里面的东西只在开着（和退场）时渲染。 */
export function Sheet({ id, label, open, onClose, children, className = '', focusContainer = false }: {
  id: string; label: string; open: boolean; onClose: () => void; children: ReactNode; className?: string; focusContainer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // 关的时候先挂 data-closing 让卡淡出，淡完（或 260ms 兜底，没有过渡的环境）才真关、卸内容；中途又开就撤回退场。
  // shown 在渲染时就跟上 open：open 变 false 的那一次渲染内容还得原样留着，等 effect 才知道就已经卸了。
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        el.showModal();
        // 设置先落到卡本身，别让第一个导航按钮凭空亮起；Tab 仍从卡内控件开始。
        if (focusContainer) el.focus({ preventScroll: true });
      }
      return;
    }
    if (!el.open) return;
    el.setAttribute('data-closing', '');
    const stop = () => { window.clearTimeout(timer); el.removeEventListener('transitionend', onEnd); el.removeAttribute('data-closing'); };
    const finish = () => { stop(); el.close(); setShown(false); };
    const onEnd = (event: TransitionEvent) => { if (event.target === el && event.propertyName === 'opacity') finish(); };
    const timer = window.setTimeout(finish, 260);
    el.addEventListener('transitionend', onEnd);
    return stop;
  }, [open, focusContainer]);
  return <dialog ref={ref} id={id} className={`sheet ${className}`} aria-label={label} tabIndex={focusContainer ? -1 : undefined}
    onClose={onClose} onCancel={e => { e.preventDefault(); onClose(); }}
    onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    {shown && children}
  </dialog>;
}

/** 卡的头：标题、关闭；整条能拖窗。 */
export function SheetHead({ title, onClose }: { title: string; onClose: () => void }) {
  return <header className="sheet-head" data-drag="">
    <h2 className="sheet-title">{title}</h2>
    <button type="button" className="icon-btn sheet-close" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="close" /></button>
  </header>;
}
