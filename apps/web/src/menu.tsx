import { useId, useRef } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode, SyntheticEvent } from 'react';
import { Icon } from './icon.tsx';

/** 菜单里的键盘：↑ ↓ 循环走，Home End 到头尾。挂在 popover 那一层的 onKeyDown 上。 */
export const menuKeys = (event: KeyboardEvent<HTMLElement>) => {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('.menu-item:not(:disabled)')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const to = event.key === 'ArrowDown' ? (at + 1) % items.length
    : event.key === 'ArrowUp' ? (at <= 0 ? items.length : at) - 1
    : event.key === 'Home' ? 0
    : event.key === 'End' ? items.length - 1
    : null;
  if (to === null) return;
  event.preventDefault();
  items[to]?.focus();
};

/** 菜单开合（popover 的 onToggle）：触发钮（popovertarget 或 aria-controls 指着它的那个）跟着 aria-expanded，开着时保持按下的样子；
 *  开的时候焦点落到选中项，没有选中项落第一项。悬停开的传 focus=false，不抢焦点。 */
export const menuToggled = (event: SyntheticEvent<HTMLElement>, focus = true) => {
  const menu = event.currentTarget;
  const open = (event.nativeEvent as ToggleEvent).newState === 'open';
  const id = CSS.escape(menu.id);
  document.querySelector(`[popovertarget="${id}"], [aria-controls="${id}"]`)?.setAttribute('aria-expanded', String(open));
  if (open && focus) (menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLElement>('.menu-item:not(:disabled)'))?.focus();
};

/** 图标按钮点开的小菜单：单选，当前项打勾。开合、点外面收起、Esc 都交给浏览器的 popover。 */
export function Menu<T extends string>({ label, icon, options, value, onChange, disabled }: {
  label: string; icon: ReactNode; options: readonly (readonly [T, string])[]; value: T; onChange: (value: T) => void; disabled?: boolean;
}) {
  const id = useId();
  const anchor = `--menu-${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const list = useRef<HTMLDivElement>(null);
  return <>
    <button type="button" className="icon-btn" aria-label={label} aria-haspopup="menu" title={label} disabled={disabled} popoverTarget={id} style={{ anchorName: anchor } as CSSProperties}>{icon}</button>
    <div ref={list} id={id} popover="auto" className="menu" role="menu" aria-label={label} style={{ positionAnchor: anchor } as CSSProperties} onKeyDown={menuKeys} onToggle={event => menuToggled(event)}>
      {options.map(([key, text]) => <button key={key} type="button" className="menu-item" role="menuitemradio" aria-checked={value === key}
        onClick={() => { list.current?.hidePopover(); if (key !== value) onChange(key); }}>
        <span className="menu-check"><Icon name="check" /></span>{text}
      </button>)}
    </div>
  </>;
}
