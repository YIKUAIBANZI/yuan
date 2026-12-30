import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import type { PanelAction, PanelChoice } from './task-panel-actions.ts';

export type MenuAnchor = { x: number; y: number; trigger: HTMLElement };
const GROUPS: PanelAction['group'][] = ['do', 'keep', 'end'];
// 指针斜着划向子菜单会擦过别的项，等这么久再换。
const HOVER_MS = 120;
const EDGE = 8;
const OUT_MS = 90;
const reason = (e: unknown) => e instanceof Error ? e.message : '没有收到确认，请重试';
const items = (menu: HTMLElement | null) => [...menu?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? []];
/** ↑ ↓ 循环走，Home End 到头尾，打字跳到那个字开头的一项。 */
function walk(event: KeyboardEvent, menu: HTMLElement | null): boolean {
  const all = items(menu); const now = all.indexOf(document.activeElement as HTMLButtonElement);
  const to = event.key === 'ArrowDown' ? (now + 1) % all.length : event.key === 'ArrowUp' ? (now <= 0 ? all.length : now) - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : null;
  if (to === null) return false;
  event.preventDefault(); all[to]?.focus();
  return true;
}

/** 任务菜单：摆在点的那一点，靠边就往里收。带子菜单的项指着或按 → 打开。pick：只挑这一项里的，不出菜单，直接列它的名单。 */
export function TaskPanelMenu({ anchor, actions, close, pick }: { anchor: MenuAnchor; actions: PanelAction[]; close: () => void; pick?: PanelAction }) {
  const menu = useRef<HTMLDivElement>(null); const sub = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState('');
  const [open, setOpen] = useState<{ action: PanelAction; from: HTMLElement; focus: boolean } | null>(null);
  const [choices, setChoices] = useState<PanelChoice[] | string | null>(null);
  const hover = useRef(0);
  const leaving = useRef(0);
  // 焦点当场还回去，样子淡出完再拆：连着点下一处不用等它。
  const fade = () => {
    window.clearTimeout(leaving.current);
    const shown = [menu.current, sub.current].filter(el => el !== null);
    if (!shown[0]?.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { close(); return; }
    for (const el of shown) { el.style.pointerEvents = 'none'; el.inert = true; el.animate({ opacity: 0 }, { duration: OUT_MS, easing: 'ease-out', fill: 'forwards' }); }
    leaving.current = window.setTimeout(close, OUT_MS);
  };
  const dismiss = () => { fade(); anchor.trigger.focus({ preventScroll: true }); };
  // 淡出到一半又在同一行右键：接着用，不让上一次的收尾把它拆了。只认又点了一次；
  // 动作做完任务状态变了、菜单项跟着增减，那不算，不然菜单会留在原地挡着这一行。
  useLayoutEffect(() => {
    const el = menu.current; if (!el || !leaving.current) return;
    window.clearTimeout(leaving.current); leaving.current = 0; el.inert = false; el.style.pointerEvents = ''; for (const a of el.getAnimations?.() ?? []) a.cancel(); setOpen(null);
  }, [anchor]);
  useLayoutEffect(() => {
    const el = menu.current; if (!el) return;
    // 量布局尺寸：弹出动画从缩小开始，getBoundingClientRect 量到的偏小，贴边时会出屏。
    const x = Math.max(EDGE, Math.min(anchor.x, window.innerWidth - el.offsetWidth - EDGE)); const y = Math.max(EDGE, Math.min(anchor.y, window.innerHeight - el.offsetHeight - EDGE));
    el.style.left = `${x}px`; el.style.top = `${y}px`;
    // 从点的那一点长出来。
    el.style.transformOrigin = `${anchor.x - x}px ${anchor.y - y}px`;
  }, [anchor, error, actions.length, pick && choices]);
  useLayoutEffect(() => { items(menu.current)[0]?.focus({ preventScroll: true }); }, [anchor, pick && choices]);
  useLayoutEffect(() => {
    const el = sub.current; if (!el || !open || !menu.current) return;
    const box = menu.current.getBoundingClientRect(); const row = open.from.getBoundingClientRect();
    const right = box.right + el.offsetWidth + EDGE <= window.innerWidth;
    el.dataset.side = right ? 'right' : 'left';
    el.style.left = `${right ? box.right - 2 : Math.max(EDGE, box.left - el.offsetWidth + 2)}px`;
    el.style.top = `${Math.max(EDGE, Math.min(row.top - 4, window.innerHeight - el.offsetHeight - EDGE))}px`;
    if (open.focus && Array.isArray(choices)) items(el)[0]?.focus({ preventScroll: true });
  }, [open, choices]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !sub.current?.contains(event.target as Node)) fade(); };
    const gone = () => close();
    document.addEventListener('pointerdown', outside); window.addEventListener('resize', gone); window.addEventListener('blur', gone);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', gone); window.removeEventListener('blur', gone); };
  });
  useEffect(() => () => { window.clearTimeout(hover.current); window.clearTimeout(leaving.current); }, []);
  const shown = pick ?? open?.action;
  const more = shown?.more;
  useEffect(() => {
    if (!more) return;
    let live = true; setChoices(null);
    void Promise.resolve().then(more).then(list => { if (live) setChoices(list); }, (e: unknown) => { if (live) setChoices(reason(e)); });
    return () => { live = false; };
    // 菜单开着时父层会重画，动作是新造的；认项不认函数，不然名单会反复重读。
  }, [shown?.id]);
  const act = async (id: string, run: () => unknown) => {
    setBusy(id); setError('');
    try { await run(); dismiss(); } catch (e) { setError(reason(e)); setOpen(null); } finally { setBusy(null); }
  };
  const point = (action: PanelAction, from: HTMLElement) => {
    window.clearTimeout(hover.current);
    if (action.id === open?.action.id) return;
    hover.current = window.setTimeout(() => setOpen(action.more ? { action, from, focus: false } : null), HOVER_MS);
  };
  const back = () => { open?.from.focus({ preventScroll: true }); setOpen(null); };
  const groups = GROUPS.map(g => actions.filter(a => a.group === g)).filter(g => g.length > 0);
  const list = <>
    {choices === null && <p className="menu-note" role="status">正在读取</p>}
    {typeof choices === 'string' && <p className="menu-note" role="alert">{choices}</p>}
    {Array.isArray(choices) && choices.length === 0 && <p className="menu-note" role="status">没有其他可用的工人</p>}
    {Array.isArray(choices) && choices.map(c => <button key={c.id} type="button" className="menu-item" role={c.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={c.checked} data-choice={c.id} disabled={busy !== null} aria-busy={busy === c.id || undefined} onClick={() => void act(c.id, c.run)}>
      {c.face ? <Avatar name={c.face} size="m" /> : <span className="menu-check"><Icon name="check" /></span>}
      <span className="menu-label">{c.label}</span>{c.note && <span className="menu-aside">{c.note}</span>}
    </button>)}
  </>;
  const quiet = { onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); } };
  const body = <>
    <div ref={menu} className="task-panel-menu" role="menu" aria-label={pick?.label ?? '任务操作'} style={{ left: anchor.x, top: anchor.y }} {...quiet} onKeyDown={e => {
      if (walk(e, menu.current)) return;
      if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); dismiss(); }
      const action = actions.find(a => a.id === (e.target as HTMLElement).dataset.action);
      if (e.key === 'ArrowRight' && action?.more) { e.preventDefault(); setOpen({ action, from: e.target as HTMLElement, focus: true }); }
    }}>
      {pick && list}
      {groups.map((group, n) => <Fragment key={group[0]?.group}>
        {n > 0 && <div className="menu-gap" role="separator" />}
        {group.map(a => <button type="button" key={a.id} data-action={a.id} className="menu-item" role="menuitem" data-danger={a.danger || undefined} disabled={busy !== null} aria-busy={busy === a.id || undefined}
          aria-haspopup={a.more ? 'menu' : undefined} aria-expanded={a.more ? open?.action.id === a.id : undefined}
          onPointerEnter={e => point(a, e.currentTarget)} onClick={e => { if (a.more) setOpen({ action: a, from: e.currentTarget, focus: true }); else if (a.run) void act(a.id, a.run); }}>
          <Icon name={a.icon} /><span className="menu-label">{a.label}</span>{a.more && <span className="menu-chev"><Icon name="chevron" /></span>}
        </button>)}
      </Fragment>)}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
    {open && <div ref={sub} className="task-panel-menu task-panel-submenu" role="menu" aria-label={open.action.label} {...quiet} onPointerEnter={() => window.clearTimeout(hover.current)} onKeyDown={e => {
      if (walk(e, sub.current)) return;
      if (e.key === 'ArrowLeft' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); back(); }
    }}>
      {list}
    </div>}
  </>;
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
