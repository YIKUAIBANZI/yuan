// 盖住整页的那一层（放大的预览、窄屏的抽屉）：开着时 Tab 只在里面转，关掉后焦点回到打开它的地方。
// 设置这类大卡是原生 dialog，浏览器自己管，不走这里。
import { useEffect } from 'react';
import type { RefObject } from 'react';
import { NARROW } from './use-window.ts';

const REACHABLE = 'a[href], button, input, select, textarea, iframe, [tabindex]';
const layers: { box: HTMLElement; narrow: boolean }[] = [];
const top = () => layers.findLast(l => !l.narrow || matchMedia(NARROW).matches);
/** 有一层盖着：底下的输入框看不见，不往那儿落字。 */
export const covered = () => top() !== undefined;

const reachable = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>(REACHABLE)]
  .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.checkVisibility({ visibilityProperty: true }) && !el.closest('[inert]'));

function onTab(event: KeyboardEvent) {
  const layer = top();
  // 菜单、大卡开在这一层上面时，Tab 归它们。
  if (event.key !== 'Tab' || event.defaultPrevented || !layer || document.querySelector(':popover-open, dialog:modal')) return;
  const all = reachable(layer.box);
  const [first, last] = [all[0], all.at(-1)];
  const at = document.activeElement;
  const next = !layer.box.contains(at) ? (event.shiftKey ? last : first)
    : event.shiftKey ? (at === first || at === layer.box ? last : null)
    : at === last ? first : null;
  if (!next) return;
  event.preventDefault();
  next.focus();
}

// WebKit 里点按钮不给它焦点，只看 activeElement 不知道是从哪儿打开的。
let pressed: HTMLElement | null = null;
const onPress = (event: PointerEvent) => { pressed = event.target instanceof Element ? event.target.closest<HTMLElement>('button, a, [tabindex]') : null; };

/** narrow：只有窄屏上它才是盖住整页的抽屉，宽屏上是并排的一栏。 */
export function useTrap(box: RefObject<HTMLElement | null>, on: boolean, narrow = false) {
  useEffect(() => {
    document.addEventListener('pointerdown', onPress, true);
    window.addEventListener('keydown', onTab, true);
  }, []);
  useEffect(() => {
    if (!on || !box.current) return;
    const layer = { box: box.current, narrow };
    const from = document.activeElement === document.body ? pressed : document.activeElement;
    layers.push(layer);
    return () => {
      const was = covered();
      layers.splice(layers.indexOf(layer), 1);
      const at = document.activeElement;
      // 关的同时已经有人把焦点放到了别处（发完一句回到主输入框），不抢。
      if (was && from instanceof HTMLElement && (at === document.body || layer.box.contains(at))) from.focus({ preventScroll: true });
    };
  }, [box, on, narrow]);
}
