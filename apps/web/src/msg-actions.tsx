import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { QUICK_REACTIONS, REACTION_RATING } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import type { ChatMessage } from './chat-state.ts';
import { reportWords } from './conclusion.ts';
import { useCopied } from './copied.ts';
import { EMOJI_GROUPS } from './emoji.ts';
import { Icon } from './icon.tsx';
import { ownWords } from './quote-body.ts';
import { clockTime, formatThreadTime } from './thread-state.ts';

/** 输入框上挂着的回复：回的是哪句、带不带线索、是不是自己说的、引的哪段。 */
export type Reply = { eventId: string; threadId: string | null; mine: boolean; quote: string };
export type OnReact = (message: ChatMessage, emoji: string, on: boolean) => void;
export type OnReply = (message: ChatMessage, quote: string) => void;

/** 点上或收回一个表情之后的那一排：👍 和 👎 只留一个、排在最前，别的按点的先后。 */
export function toggled(list: readonly string[], emoji: string, on: boolean): string[] {
  const rating = emoji in REACTION_RATING;
  const rest = list.filter(e => e !== emoji && !(on && rating && e in REACTION_RATING));
  return !on ? rest : rating ? [emoji, ...rest] : [...rest, emoji];
}

/** 这句里选中的字；选区不全在这句里就当没选。 */
function picked(node: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !node.contains(sel.anchorNode) || !node.contains(sel.focusNode)) return '';
  return sel.toString().trim();
}
/** 复制、引用拿的字：元末行的选项是钮，不算话。 */
const wordsOf = (message: ChatMessage) => message.actor === 'banz' ? message.text : choices(message.text).text;

const nodeOf = (message: ChatMessage) => document.getElementById(`message-${message.event_id}`);
/** 引整句：气泡上看得见的字（元的话是排好版的字，不是 Markdown 原文）。core 只看得到引的字，气泡里省掉的任务名和工人问的原话要补回来。 */
export function wholeOf(message: ChatMessage): string {
  if (message.actor === 'banz') return ownWords(message.text);
  const node = nodeOf(message);
  const seen = node?.querySelector<HTMLElement>('[data-message-text]')?.innerText.trim();
  return node?.dataset.whole ?? (seen ? `${node?.dataset.lead ?? ''}${seen}` : wordsOf(message).trim());
}
/** 回复引哪段：这句里选了字就是选的那段，没选就是整句。 */
export function quoteOf(message: ChatMessage): string {
  const node = nodeOf(message);
  return node && picked(node) || wholeOf(message);
}

/** 悬停时站在气泡旁边的一条：元的话 回应、回复、更多，自己的话 回复、更多，最后是时间。
 *  回应和更多的弹层是整列共用的一个（MessageMenu），点这两个钮由它接。不用 hook：ChatLog 的单测直接调它。 */
export function msgBar(message: ChatMessage, onReply: OnReply) {
  const mine = message.actor === 'banz';
  return <span className="msg-side msg-bar">
    {!mine && <button type="button" className="msg-bar-btn" aria-label="回应" title="回应" aria-haspopup="menu" data-msg-act="react"><Icon name="smile" /></button>}
    <button type="button" className="msg-bar-btn" aria-label="回复" title="回复" onClick={() => onReply(message, quoteOf(message))}><Icon name="reply" /></button>
    <button type="button" className="msg-bar-btn" aria-label="更多" title="更多" aria-haspopup="menu" data-msg-act="more"><Icon name="more" /></button>
    {message.occurred_at && <time className="msg-when" dateTime={message.occurred_at}>{clockTime(message.occurred_at)}</time>}
  </span>;
}

/** 主人点在元这句上的表情：贴在气泡下沿，点一下收回。 */
export function reactionChips(message: ChatMessage, list: readonly string[], onReact: OnReact) {
  if (list.length === 0) return null;
  return <div className="msg-reactions">
    {list.map(e => <button key={e} type="button" className="msg-reaction msg-reacted" aria-label={`撤销回应 ${e}`} title="撤销回应" data-reaction={e} onClick={() => onReact(message, e, false)}>{e}</button>)}
  </div>;
}

/** 弹层贴着谁：右键是鼠标那一点，点钮是钮的上下沿。 */
type Anchor = { left: number; top: number; bottom: number };
// react：点「回应」出的那排表情；more：点「更多」，只有复制和时间；menu：右键，表情、回复、复制都在。
// from：键盘按开的那颗钮，关掉时焦点还给它，旁边那条接着亮；鼠标开的没有，焦点回到那句。
type Open = { id: string; mode: 'react' | 'more' | 'menu'; at: Anchor; sel: string; panel: boolean; from: HTMLElement | null };
// 弹层离窗口边、离钮留多少。
const EDGE = 8;
const GAP = 4;
// 表情盘一行几个：和样式里的列数一致，上下键按它跳行。
const GRID_COLS = 8;

/** 摆在锚点下面，下面放不下翻到上面；左右夹在窗口里。 */
function place(menu: HTMLElement, at: Anchor) {
  const { width, height } = menu.getBoundingClientRect();
  const gap = at.top === at.bottom ? 0 : GAP;
  const below = at.bottom + gap;
  const top = below + height <= innerHeight - EDGE ? below : Math.max(EDGE, at.top - gap - height);
  const left = Math.min(Math.max(EDGE, at.left), innerWidth - width - EDGE);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/** 一列对话共用的一个回应盘和菜单。挂在列里，在列上听右键和气泡旁的「回应」「更多」；「更多」里只有复制和时间，回应和回复旁边已经有钮了。
 *  链接、图片、文件卡上的右键不接，留给浏览器自己的菜单。 */
export function MessageMenu({ messages, titles = [], reactionsOf, onReact, onReply }: {
  messages: readonly ChatMessage[]; /** 手上的任务名：汇报复制成看得见的那句。 */ titles?: readonly string[]; reactionsOf: (message: ChatMessage) => readonly string[]; onReact: OnReact; onReply: OnReply;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [copied, copy] = useCopied();
  const copiedFor = useRef<Open | null>(null);
  const back = useRef<HTMLElement | null>(null);
  const message = open ? messages.find(m => m.event_id === open.id) ?? null : null;

  useEffect(() => {
    const column = ref.current?.parentElement;
    if (!column) return;
    const articleOf = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>('[data-acts]') : null;
    const onContext = (event: MouseEvent) => {
      const target = event.target as Element;
      const article = articleOf(target);
      if (!article?.dataset.messageId || target.closest('a, img, video, .msg-files, .file-card')) return;
      event.preventDefault();
      setOpen({ id: article.dataset.messageId, mode: 'menu', at: { left: event.clientX, top: event.clientY, bottom: event.clientY }, sel: picked(article), panel: false, from: null });
    };
    const onClick = (event: MouseEvent) => {
      const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-msg-act]') : null;
      const article = articleOf(button);
      if (!button || !article?.dataset.messageId) return;
      const id = article.dataset.messageId;
      const mode = button.dataset.msgAct === 'react' ? 'react' : 'more';
      const r = button.getBoundingClientRect();
      // 再点同一个钮是收起。
      setOpen(o => o?.id === id && o.mode === mode ? null : { id, mode, at: { left: r.left, top: r.top, bottom: r.bottom }, sel: picked(article), panel: false, from: event.detail === 0 ? button : null });
    };
    column.addEventListener('contextmenu', onContext);
    column.addEventListener('click', onClick);
    return () => { column.removeEventListener('contextmenu', onContext); column.removeEventListener('click', onClick); };
  }, []);

  // 开着时：点外面、Esc、滚动、窗口变了都收起。点的是气泡旁的钮就交给上面的 click 去开合。
  const shown = open !== null;
  useEffect(() => {
    if (!shown) return;
    const inside = (target: EventTarget | null) => target instanceof Node && ref.current?.contains(target) === true;
    const down = (event: PointerEvent) => { if (!inside(event.target) && !(event.target instanceof Element && event.target.closest('[data-msg-act]'))) setOpen(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(null); } };
    const away = (event: Event) => { if (!inside(event.target)) setOpen(null); };
    const close = () => setOpen(null);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', away, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', away, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [shown]);

  // 弹层进顶层（对话栏是容器查询的容器，fixed 会跟着它走），摆好位置；那句开着弹层时旁边那条一直亮着。
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const article = open && message ? document.getElementById(`message-${open.id}`) : null;
    if (!open || !message) {
      if (menu.matches(':popover-open')) {
        if (menu.contains(document.activeElement)) back.current?.focus({ preventScroll: true });
        menu.hidePopover();
      }
      return;
    }
    if (!menu.matches(':popover-open')) { menu.showPopover(); menu.focus({ preventScroll: true }); }
    back.current = open.from ?? article;
    place(menu, open.at);
    article?.setAttribute('data-menu', '');
    return () => article?.removeAttribute('data-menu');
  }, [open, message]);

  // 复制之后「已复制」亮一下再收起；这期间换开了别的就不管了。
  useEffect(() => {
    if (copied || copiedFor.current === null) return;
    if (copiedFor.current === open) setOpen(null);
    copiedFor.current = null;
  }, [copied]);

  const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = ref.current;
    const vertical = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    const step = vertical || (event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0);
    if (!menu || step === 0) return;
    event.preventDefault();
    const active = document.activeElement as HTMLElement | null;
    // 表情盘里上下是跳一行。
    const grid = active?.closest('.emoji-grid');
    const items = [...(grid && vertical ? grid : menu).querySelectorAll<HTMLElement>('button')];
    const at = active ? items.indexOf(active) : -1;
    const jump = grid && vertical ? step * GRID_COLS : step;
    const next = at === -1 ? (step > 0 ? 0 : items.length - 1) : grid && vertical ? Math.min(Math.max(0, at + jump), items.length - 1) : (at + jump + items.length) % items.length;
    items[next]?.focus();
  };

  const mine = message?.actor === 'banz';
  const chosen = message ? reactionsOf(message) : [];
  const pick = (emoji: string) => { if (message) onReact(message, emoji, !chosen.includes(emoji)); setOpen(null); };
  const quick = <div className="msg-menu-react" role="group" aria-label="回应">
    {QUICK_REACTIONS.map(e => <button key={e} type="button" className="msg-emoji" role="menuitemcheckbox" aria-checked={chosen.includes(e)} aria-label={e} onClick={() => pick(e)}>{e}</button>)}
    <button type="button" className="msg-emoji msg-emoji-more" aria-label="更多表情" title="更多表情" onClick={() => setOpen(o => o && { ...o, panel: true })}><Icon name="plus" /></button>
  </div>;
  const body = !open || !message ? null
    : open.panel ? <EmojiPanel chosen={chosen} onPick={pick} />
    : open.mode === 'react' ? quick
    : <>
      {open.mode === 'menu' && !mine && quick}
      {open.mode === 'menu' && <button type="button" className="menu-item" role="menuitem" onClick={() => { onReply(message, open.sel || quoteOf(message)); setOpen(null); }}><Icon name="reply" />回复</button>}
      <button type="button" className="menu-item" role="menuitem" onClick={() => { copiedFor.current = open; copy(open.sel || (mine ? message.text : reportWords(wordsOf(message), titles))); }}><Icon name={copied ? 'check' : 'copy'} />{copied ? '已复制' : '复制'}</button>
      {message.occurred_at && <p className="msg-menu-time">{formatThreadTime(message.occurred_at)}</p>}
    </>;
  return <div ref={ref} popover="manual" className="msg-menu" role="menu" aria-label={open?.mode === 'react' ? '回应' : '消息'} tabIndex={-1}
    data-mode={open?.panel ? 'panel' : open?.mode} onKeyDown={keys}>{body}</div>;
}

/** 全部表情：上面一排分类，下面一页一类、能滚。 */
function EmojiPanel({ chosen, onPick }: { chosen: readonly string[]; onPick: (emoji: string) => void }) {
  const [at, setAt] = useState(0);
  const group = EMOJI_GROUPS[at] ?? EMOJI_GROUPS[0];
  if (!group) return null;
  return <div className="emoji-panel">
    <div className="emoji-tabs" role="tablist" aria-label="表情分类">
      {EMOJI_GROUPS.map((g, i) => <button key={g.id} type="button" className="emoji-tab" role="tab" aria-selected={i === at} aria-label={g.label} title={g.label} onClick={() => setAt(i)}>{g.icon}</button>)}
    </div>
    <div className="emoji-grid" role="group" aria-label={group.label}>
      {group.list.map(e => <button key={e} type="button" className="msg-emoji" aria-label={e} aria-pressed={chosen.includes(e)} onClick={() => onPick(e)}>{e}</button>)}
    </div>
  </div>;
}
