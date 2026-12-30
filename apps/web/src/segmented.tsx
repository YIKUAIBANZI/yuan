import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { Icon, type IconName } from './icon.tsx';

/** 分段选择：滑块跟着选中的那一格走，左右方向键换格。role 和选中态用哪个 aria 属性由用的地方定。 */
export function Segmented<T extends string>({ options, value, onChange, label, as = 'group', dots = [], className, icons, iconOnly = false }: {
  /** value 不在 options 里就是一格都没选中。 */
  options: readonly (readonly [T, string])[]; value: T | null; onChange: (value: T) => void; label: string; as?: 'group' | 'nav';
  /** 加在 seg 后面的类：撑满一行、换个外边距之类。 */
  className?: string;
  /** 哪几格右上角带一个点：那一页有新东西等着看。 */
  dots?: readonly T[];
  /** 字前面的图标；iconOnly 只画图标，字留给悬停和读屏。 */
  icons?: Record<T, IconName>; iconOnly?: boolean;
}) {
  const root = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    const on = el?.querySelector<HTMLElement>('[data-on]');
    if (!el) return;
    if (!on) { el.style.setProperty('--seg-w', '0px'); return; }
    const place = () => {
      el.style.setProperty('--seg-x', `${on.offsetLeft}px`);
      el.style.setProperty('--seg-w', `${on.offsetWidth}px`);
    };
    place();
    // 撑满一行的分段跟着右栏变宽变窄，格子宽了滑块也得跟上。
    const watch = new ResizeObserver(place);
    watch.observe(el);
    // 第一次摆好位置不要动画，之后才滑。
    const ready = requestAnimationFrame(() => { el.dataset.ready = ''; });
    return () => { cancelAnimationFrame(ready); watch.disconnect(); };
  }, [value, options]);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = options[(options.findIndex(([key]) => key === value) + step + options.length) % options.length];
    if (!next) return;
    onChange(next[0]);
    root.current?.querySelector<HTMLElement>(`[data-key="${next[0]}"]`)?.focus();
  };
  // 一格都没选中（值还没读到）时让第一格接 Tab，不然整组键盘进不去。
  const first = options.some(([key]) => key === value) ? null : options[0]?.[0];
  const buttons = options.map(([key, text]) => <button key={key} type="button" data-key={key} data-on={value === key ? '' : undefined} data-dot={dots.includes(key) && value !== key ? '' : undefined}
    {...(as === 'nav' ? { 'aria-current': value === key ? 'page' as const : undefined } : { 'aria-pressed': value === key })}
    title={iconOnly ? text : undefined} aria-label={iconOnly ? text : undefined}
    tabIndex={value === key || key === first ? 0 : -1} onClick={() => onChange(key)}>{icons && <Icon name={icons[key]} />}{!iconOnly && text}</button>);
  const hold = (el: HTMLElement | null) => { root.current = el; };
  const look = ['seg', iconOnly && 'seg-icons', className].filter(Boolean).join(' ');
  return as === 'nav'
    ? <nav ref={hold} className={look} aria-label={label} onKeyDown={onKeyDown}>{buttons}</nav>
    : <div ref={hold} className={look} role="group" aria-label={label} onKeyDown={onKeyDown}>{buttons}</div>;
}
