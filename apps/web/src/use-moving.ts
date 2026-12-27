import { useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

// 会改对话列宽度的过渡：左栏前面垫宽的那块空白（.board::before），右栏的宽和左右外边距。右栏里面自己的过渡也会冒上来，按元素认。
const WS_PROPS = ['width', 'margin-left', 'margin-right'];
const widens = (event: TransitionEvent, board: HTMLElement) => event.target === board
  ? event.pseudoElement === '::before' && event.propertyName === 'width'
  : (event.target as Element).id === 'workspace' && WS_PROPS.includes(event.propertyName);
// 开合之后等这么多帧还没有过渡在跑，就是这次变化不改宽度（滑出、窄屏抽屉），自己摘掉。
const CHECK_FRAMES = 3;

// 滑的时候跟着走的几块，各按哪条边对位置。顶栏左格内容靠左按左边；纱是 .chat-head::before，量不到伪元素，按顶栏左边算。
const GLIDERS: { sel: string; at: 'left' | 'center'; pseudo?: '::before' }[] = [
  { sel: '.chat-column', at: 'center' },
  { sel: '.composer-dock', at: 'center' },
  { sel: '.chat-head-lead', at: 'left' },
  { sel: '.chat-head > .who', at: 'center' },
  { sel: '.chat-head-tools', at: 'center' },
  { sel: '.chat-head', at: 'left', pseudo: '::before' },
];
// 列宽不会变的两对：对话列在 .chat-log 里，输入区居中的那几块在 .composer-dock 里。浮着的「回到最新」宽度和容器无关，不算。
const STEADY = '.chat-column, .composer-dock > :not(.to-latest)';

type Glide = { open: boolean; anims: Animation[] };

/** 这一块开合后宽度不变：已经顶到 max-width，展开左栏时两边自动外边距（就是容器里剩的余量）还让得出左栏那么宽。
 *  余量用 auto 外边距的实际值，不拿容器的 clientWidth：WebKit 两边都留滚动条槽位，clientWidth 只减一边。 */
const steady = (el: Element, shrink: number) => {
  const css = getComputedStyle(el);
  return el.getBoundingClientRect().width >= parseFloat(css.maxWidth) - 0.5
    && parseFloat(css.marginLeft) + parseFloat(css.marginRight) >= shrink;
};
const xOf = (el: Element, at: 'left' | 'center') => {
  const box = el.getBoundingClientRect();
  return at === 'left' ? box.left : box.left + box.width / 2;
};

/** 左右栏开合时对话列跟着走。列宽不变的左栏开合（窗口够宽）走「滑」：布局一步排成对话栏最宽的样子，各块用合成器上的位移滑到位；
 *  别的情况给对话列挂 data-moving（chat.css 据此让屏幕外的消息不重排），过渡都跑完了摘掉，同一刻把阅读位置摆回去。 */
export function useMoving(boardRef: RefObject<HTMLElement | null>, logRef: RefObject<HTMLElement | null>, pinnedRef: RefObject<boolean>, sideOpen: boolean, workspaceOpen: boolean) {
  // 用计数不用集合：中途反向开合时旧的 cancel 和新的 run 先后不定。
  const running = useRef(0);
  const last = useRef({ sideOpen, workspaceOpen });
  const glide = useRef<Glide | null>(null);
  // 没挂着时再调一次也无害：贴底的本来就在底，没贴底的前后量出来差值是 0。
  const settle = () => {
    const log = logRef.current as HTMLElement;
    const column = log.firstElementChild as HTMLElement;
    if (pinnedRef.current) { delete column.dataset.moving; log.scrollTop = log.scrollHeight; return; }
    // 屏幕外的一排完高度就变了：记下视口里第一条的位置，摘掉后把差值补到滚动上，那条在屏幕上不动。
    const edge = log.getBoundingClientRect().top;
    const first = [...column.children].find(child => child.getBoundingClientRect().bottom > edge);
    const before = first?.getBoundingClientRect().top ?? 0;
    delete column.dataset.moving;
    if (first) log.scrollTop += first.getBoundingClientRect().top - before;
  };

  // 落地：空白钉到这段滑的终点、动画撤掉、冲一次样式，再摘钉子。摘的时候空白的宽度已经是终点值，那条宽度过渡不会被触发；中间不出帧。
  const land = (board: HTMLElement) => {
    const g = glide.current as Glide;
    glide.current = null;
    board.style.setProperty('--glide-space', g.open ? 'var(--side-width)' : '0px');
    for (const anim of g.anims) anim.cancel();
    void board.offsetWidth;
    delete board.dataset.glide;
    board.style.removeProperty('--glide-space');
  };

  const slide = (board: HTMLElement, open: boolean) => {
    const parts = GLIDERS.map(g => ({ ...g, el: board.querySelector(g.sel) as HTMLElement, before: 0, after: 0, big: 0 }));
    // 纱的位置 = 顶栏左边 + 它身上还没滑完的位移。
    const x = (p: (typeof parts)[number]) => xOf(p.el, p.at) + (p.pseudo ? new DOMMatrixReadOnly(getComputedStyle(p.el, p.pseudo).transform).m41 : 0);
    for (const p of parts) p.before = x(p);
    for (const anim of glide.current?.anims ?? []) anim.cancel();
    board.dataset.glide = '';
    board.style.setProperty('--glide-space', open ? 'var(--side-width)' : '0px');
    for (const p of parts) p.after = x(p);
    board.style.setProperty('--glide-space', '0px');
    for (const p of parts) p.big = x(p);
    // 和左栏、纸边的 CSS 过渡同一组时长和曲线。构建时压缩会把 320ms 写成 .32s，按单位换算。
    const css = getComputedStyle(board);
    const t3 = css.getPropertyValue('--t-3').trim();
    const timing = { duration: parseFloat(t3) * (t3.endsWith('ms') ? 1 : 1000), easing: css.getPropertyValue('--ease-sheet').trim(), fill: 'forwards' as const };
    const anims = parts.flatMap(p => {
      const from = p.before - p.big;
      const to = p.after - p.big;
      if (Math.abs(from) < 0.5 && Math.abs(to) < 0.5) return [];
      return [p.el.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], p.pseudo ? { ...timing, pseudoElement: p.pseudo } : timing)];
    });
    const g: Glide = { open, anims };
    glide.current = g;
    const [first] = anims;
    if (!first) { land(board); return; }
    // 几段同一时长同时起步，等一段就够；被反向开合撤掉的那段不会触发 finish。
    first.onfinish = () => { if (glide.current === g) land(board); };
  };

  // 和开合同一次提交里就挂上：等 transitionrun 再挂，过渡第一帧已经全量重排过一遍了。
  useLayoutEffect(() => {
    const was = last.current;
    if (was.sideOpen === sideOpen && was.workspaceOpen === workspaceOpen) return;
    last.current = { sideOpen, workspaceOpen };
    const board = boardRef.current as HTMLElement;
    const column = (logRef.current as HTMLElement).firstElementChild as HTMLElement;
    // 这时 DOM 已是新状态，但空白的宽度过渡还在第 0 帧，量到的仍是开合前的布局。旧路还没停稳（挂着 data-moving）不滑，免得和在跑的宽度过渡打架。
    if (was.workspaceOpen === workspaceOpen && column.dataset.moving === undefined && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const shrink = sideOpen ? (board.querySelector('.side') as HTMLElement).offsetWidth : 0;
      if ([...board.querySelectorAll(STEADY)].every(el => steady(el, shrink))) { slide(board, sideOpen); return; }
    }
    if (glide.current) land(board);
    column.dataset.moving = '';
    let frame = 0;
    const check = (left: number) => { frame = requestAnimationFrame(() => { if (left > 1) check(left - 1); else if (running.current === 0) settle(); }); };
    check(CHECK_FRAMES);
    return () => { cancelAnimationFrame(frame); };
  }, [sideOpen, workspaceOpen]);

  useEffect(() => {
    const board = boardRef.current as HTMLElement;
    // 滑的时候空白的宽度过渡刚起就被钉住撤掉（先量旧布局时样式已经冲过一次），这一对 run/cancel 不算。
    const run = (event: TransitionEvent) => {
      if (board.dataset.glide !== undefined || !widens(event, board)) return;
      running.current++;
      ((logRef.current as HTMLElement).firstElementChild as HTMLElement).dataset.moving = '';
    };
    const stop = (event: TransitionEvent) => {
      if (board.dataset.glide !== undefined || !widens(event, board) || --running.current > 0) return;
      settle();
    };
    board.addEventListener('transitionrun', run);
    board.addEventListener('transitionend', stop);
    board.addEventListener('transitioncancel', stop);
    return () => {
      board.removeEventListener('transitionrun', run);
      board.removeEventListener('transitionend', stop);
      board.removeEventListener('transitioncancel', stop);
    };
  }, []);
}
