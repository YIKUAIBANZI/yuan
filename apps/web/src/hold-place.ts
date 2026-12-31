import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

/** 宽度变了、还没摆回去时发给滚动框。编辑器自己也会补滚动，要赶在这时补完，不然和这里的叠在一起。 */
export const REFOLD = 'yuan:refold';

const boxOf = (node: Node) => {
  if (node instanceof Element) return node.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(node);
  return range.getBoundingClientRect();
};

/** node 里眼前顶上那个字：下沿第一个过了 line 的。图片这类没有字的就是它自己。 */
function firstPast(node: Node, line: number): Range | null {
  const range = document.createRange();
  if (node instanceof Text) {
    // 每次只量剩下的那半截：从头量的话，几千行的纯文本每滚一下都要多量十几遍。
    let lo = 0;
    let hi = node.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      range.setStart(node, lo); range.setEnd(node, mid);
      if (range.getBoundingClientRect().bottom > line) hi = mid; else lo = mid;
    }
    range.setStart(node, lo); range.setEnd(node, hi);
    return range;
  }
  // 头像也当一整块：往里找会找到一条横线，没有高度，锚不住。
  if (node instanceof SVGElement || !node.hasChildNodes()) { range.selectNode(node); return range; }
  // 并排的几块先看靠上的：头像、动作条比旁边那段长文矮，锚在它们上面长文照样漂。
  const past = [...node.childNodes].map(child => ({ child, box: boxOf(child) })).filter(({ box }) => box.bottom > line && box.height > 0).sort((a, b) => a.box.top - b.box.top);
  for (const { child } of past) { const found = firstPast(child, line); if (found) return found; }
  return null;
}

/** 滚动的一列变宽变窄、里面的字重新折行时，眼前顶上那一行留在屏幕原处；stuck 说贴着底的就还贴着底。
 *  Mac 壳的 WebKit 没有滚动锚定。改宽没有统一的开头（拖、方向键、窗口缩放、右栏开合），所以平时滚着就记下那个字，宽度变了照它摆回去。
 *  返回的 hold：接下来这次变高变矮也照原处摆，给要当场换掉上面一段字的用。
 *  on 为假时不管：PDF 的纸是整张缩放，由 pdf.ts 自己摆。
 *  摆完把位置写进 lastTop，免得调用方当成主人滚的。和 useGutter 一起用时要写在它后面：同一帧里等它改完内边距再量。 */
export function useHoldPlace(boxRef: RefObject<HTMLElement | null>, stuck: () => boolean, lastTop: RefObject<number>, on = true): () => void {
  const held = useRef(false);
  const isStuck = useRef(stuck);
  isStuck.current = stuck;
  useLayoutEffect(() => {
    if (!on) return;
    const box = boxRef.current as HTMLElement;
    let width = 0;
    // 不直接用 clientWidth：它取整，动画里宽度差不到 1px 也会多折一行。按布局的最小单位 1/64px 比：量出来的小数末尾会抖。
    const widthOf = () => Math.round((box.getBoundingClientRect().width - box.offsetWidth + box.clientWidth) * 64);
    // 用 Range 记：那个字被 React 换掉时它自己收成空的，认得出来。
    let anchor: { at: Range; top: number } | null = null;
    // 上次摆到哪。拖到底被夹住时字不在原处，但锚点不能换，拖回来还要靠它还原。
    let placed = -1;
    const topOf = (at: Range) => {
      const rect = at.getBoundingClientRect();
      return at.collapsed || rect.height === 0 ? null : rect.top - box.getBoundingClientRect().top;
    };
    const take = () => {
      // 滚动事件比 ResizeObserver 先到：宽度已经又变了的话，字已经漂开，这时记下的不是原处。
      if (widthOf() !== width || box.scrollTop === placed) return;
      placed = -1;
      const now = anchor && topOf(anchor.at);
      // 位置变了、字没动（往上翻出一页、开合停稳时补的那一下）：不是主人滚的，锚点接着用，反复开合才不会一行一行往上爬。
      if (anchor && now !== null && Math.abs(now - anchor.top) < 1) { lastTop.current = box.scrollTop; return; }
      anchor = null;
      if (box.scrollTop <= 0) return;
      // 滚到头时第一行停的地方：主对话由此让开浮着的顶栏。
      const pad = (el: Element | null) => el ? parseFloat(getComputedStyle(el).paddingTop) : 0;
      const at = firstPast(box, box.getBoundingClientRect().top + pad(box) + pad(box.firstElementChild));
      const top = at && topOf(at);
      if (at && top !== null) anchor = { at, top };
    };
    const observer = new ResizeObserver(() => {
      const now = widthOf();
      if (now === 0) return;
      const turned = now !== width;
      width = now;
      const back = turned || held.current;
      held.current = false;
      if (turned) box.dispatchEvent(new Event(REFOLD));
      if (isStuck.current()) { box.scrollTop = box.scrollHeight; lastTop.current = box.scrollTop; placed = -1; }
      else if (back && anchor) {
        const top = topOf(anchor.at);
        // 一直照最初那个位置摆：每帧重记的话取整误差会攒起来，拖过去再拖回来就回不到原处。
        if (top !== null) { box.scrollTop += top - anchor.top; placed = lastTop.current = box.scrollTop; return; }
      }
      take();
    });
    observer.observe(box);
    if (box.firstElementChild) observer.observe(box.firstElementChild);
    box.addEventListener('scroll', take);
    return () => { observer.disconnect(); box.removeEventListener('scroll', take); };
  }, [on]);
  return () => { held.current = true; };
}
