import { useLayoutEffect } from 'react';
import type { RefObject } from 'react';

/** 各引擎滚动条槽位宽度不一（实测 Chromium 两边各 11px，Mac 壳的 WKWebView 各 13px）：量出来写给样式抵掉，气泡边才和输入框对齐。
 *  拿对话列的位置量，不用 clientWidth：WebKit 两边都留了槽位，clientWidth 却只减一边。
 *  顺手按内容区宽度挂 data-tight（chat.css 用它代替容器查询）。 */
export function useGutter(logRef: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const log = logRef.current as HTMLElement;
    const board = log.closest('.board') as HTMLElement;
    const column = log.firstElementChild as HTMLElement;
    const css = getComputedStyle(column);
    const tight = parseFloat(css.getPropertyValue('--chat-tight'));
    let applied = 0;
    const sync = () => {
      // 左栏滑着开合时列带着位移，量出来不对；那种开合列宽不变，槽位和 data-tight 本来就不用改。
      if (board.dataset.glide !== undefined) return;
      const box = column.getBoundingClientRect();
      // 取整：开合过渡里量出来在 10.99997 和 11.00003 之间抖，变量每帧一变，整条对话每帧都要重算样式。
      const gutter = Math.round(box.left - log.getBoundingClientRect().left - parseFloat(css.marginLeft));
      // 左右内边距各减去槽位：先按改完槽位后的内边距算内容区，写完属性就不用再量一次。
      const inner = box.width - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) + 2 * (gutter - applied);
      applied = gutter;
      log.style.setProperty('--chat-gutter', `${gutter}px`);
      column.toggleAttribute('data-tight', inner <= tight);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(log);
    return () => observer.disconnect();
  }, []);
}
