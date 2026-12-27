import { BridgeRows, names, targets, type Target } from './bridge-desk.tsx';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode, RefObject } from 'react';
import { MAIN_CONV } from '@yuan/shared';
import type { ChannelView, ConversationView, FilesResponse, OutputFile, TaskView, ThreadView } from '@yuan/shared';
import { convTitle, layout, type Conversations } from './conversations.ts';
import { Icon } from './icon.tsx';
import { menuKeys, menuToggled } from './menu.tsx';
import { MessageLine, useMessageSearch } from './message-search.tsx';
import { nudgeResize, startResize, type Pane } from './pane-resize.ts';
import type { Conversation } from './route.ts';
import type { Schedules } from './schedules-pane.tsx';
import { useZoneDrag } from './side-drag.ts';
import { useSettingsFind } from './settings/find.ts';
import type { SettingsAt } from './settings/sheet.tsx';
import { ConvItem, Fold, SideRows, currentMark, shortTime, type RowActs } from './side-rows.tsx';
import type { BoardRead } from './task-thread.tsx';
import type { AvatarState } from './ui-state.ts';
import { useTrap } from './use-trap.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

/** 搜索命中：大小写不敏感的子串，q 已经 trim 并转小写。 */
export const matches = (text: string, q: string) => text.toLowerCase().includes(q);

/** 左栏收起时的样子：open 占一栏；collapsed 藏到左边外；peek 是收起时悬停滑出来、浮在对话上的那一层。 */
export type SideMode = 'open' | 'collapsed' | 'peek';

// 左栏能拖多窄多宽。往左拖过最窄就收起。
export const SIDE_MIN = 200;
const SIDE_MAX = 480;
export const isSideWidth = (v: unknown): v is number | null => v === null || (typeof v === 'number' && v >= SIDE_MIN && v <= SIDE_MAX);
export const sideStyle = (width: number | null) => width === null ? undefined : { '--side-width': `${width}px` } as CSSProperties;
/** 右栏开着时还要给它留出最窄那一截，左栏拉宽不把对话挤没。 */
export type SideResize = { width: number | null; set: (width: number | null) => void; collapse: () => void; board: RefObject<HTMLElement | null>; room: () => number };

const LONG_PRESS_MS = 400;
const HOVER_OPEN_MS = 120;
const HOVER_CLOSE_MS = 200;

type Hit = { key: string; text: ReactNode; note?: string; wide?: true; open: () => void };

/** 左栏：顶行收起钮、搜索和「＋」；上面是元、bot 和固定的对话，下面是其余对话，旁聊缩进挂在各自下面；底下靠右一个设置。 */
export function Sidebar({ mode, searchAsk, onToggle, resize, avatar, name, last, needsMe, unread, conv, onOpen, convs, onSide, onNewConversation, onNewBot, onBridge,
  read, tasks, onSearch, schedules, threads, channels, onTask, onFile, onSchedule, onThread, onMessage, onSettings }: {
  mode: SideMode;
  /** ⌘K 的次数：变了就把焦点放进搜索框、全选旧查询。 */
  searchAsk: number;
  onToggle: (() => void) | null;
  resize: SideResize;
  avatar: AvatarState; name: string; last: { text: string; at: string | null } | null; needsMe: boolean; unread: boolean;
  conv: Conversation; onOpen: (id: Conversation) => void;
  convs: Conversations; onSide: () => void; onNewConversation: () => void;
  onBridge: (target: Target) => void;
  /** 旧 core 没有 bot 时是 null，菜单里不画那一项。 */
  onNewBot: (() => void) | null;
  read: BoardRead; tasks: TaskView[];
  /** 开始搜的那一下：任务要能搜到更早结束的。 */
  onSearch: () => void; schedules: Schedules; threads: ThreadView[]; channels: ChannelView[];
  onTask: (id: string) => void; onFile: (id: string) => void; onSchedule: (id: string) => void; onThread: (eventId: string) => void;
  onMessage: (eventId: string, conv: Conversation) => void;
  onSettings: (at?: SettingsAt) => void;
}) {
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false);
  const [files, setFiles] = useState<OutputFile[]>([]);
  const settings = useSettingsFind(read, channels);
  // 搜索结果里方向键停在哪一项；查询一变回到第一项。
  const [active, setActive] = useState(0);
  const lower = useRef<HTMLElement>(null);
  const drawer = useRef<HTMLElement>(null);
  useTrap(drawer, mode === 'peek', true);
  const plusMenu = useRef<HTMLDivElement>(null);
  // quiet：「＋」的菜单是悬停开的，开了不抢焦点。
  const press = useRef<{ timer: number; fired: boolean; quiet: boolean }>({ timer: 0, fired: false, quiet: false });
  const hover = useRef(0);
  const label = mode === 'peek' ? '固定侧边栏' : '收起侧边栏';
  const q = query.trim().toLowerCase();
  const hit = (text: string) => matches(text, q);
  const messages = useMessageSearch(read, q, composing);
  const { top, bottom, sides } = layout(convs.list);
  const here = convs.find(conv);
  const mainSides = sides.get(MAIN_CONV) ?? [];

  // 切到一条折起来的旁聊：把它的上一级展开，不然左栏里找不到它。
  // 只跟着「换了对话」走：看着它时主人自己折起来的，折着；刷新后还停在它上面，也折着。
  const shown = useRef(conv);
  useEffect(() => {
    if (conv === shown.current) return;
    shown.current = conv;
    if (here?.kind === 'side' && here.parent !== null && convs.folded(here.parent)) convs.fold(here.parent, false);
  }, [conv]);
  const searchInput = useRef<HTMLInputElement>(null);
  // 和展开左栏同一次提交：跑到这里时 inert 已摘、data-side 已变，focus 落得上。
  useEffect(() => { if (searchAsk === 0) return; searchInput.current?.focus(); searchInput.current?.select(); }, [searchAsk]);

  const drag = useZoneDrag({
    top: top.map(c => c.id), bottom: bottom.map(c => c.id), stay: top.flatMap(c => c.kind === 'bot' ? [c.id] : []), lower,
    // 没放成时列表已经重读回原样，看得见；拖的这一下没有地方挂错误。
    place: (id, pinned, index) => void convs.place(id, pinned, index).catch(() => undefined),
  });
  const acts: RowActs = {
    open: onOpen,
    rename: (id, title) => convs.patch(id, { title }),
    pin: (id, pinned) => convs.place(id, pinned, pinned ? top.length : 0),
    unread: c => convs.unread(c, conv),
    // 归档的是眼前这条或它的上一级：回到它的上一级，没有就回元。
    archive: async view => {
      await convs.archive(view.id);
      if (conv === view.id || here?.parent === view.id) onOpen(view.kind === 'side' && view.parent !== null ? view.parent : MAIN_CONV);
    },
  };

  // 产出没有推送：每次开始搜的那一下重读一遍。更早结束的任务也在这时取齐。
  const search = (next: string) => {
    if (query.trim() === '' && next.trim() !== '') {
      onSearch();
      void read('/api/files').then(async r => { if (r.ok) setFiles((await r.json() as FilesResponse).files); });
      settings.ask();
    }
    setQuery(next); setActive(0);
  };
  // 主线和旁聊里答话的是元，bot 和直连对话里就是那条对话的名字。
  const speaker = (id: string, title: string, actor: string) => actor === 'banz' ? '你'
    : id === MAIN_CONV || convs.find(id)?.kind === 'side' ? name : title;
  const showYuan = q === '' || hit(name) || hit('元');
  const groups: [string, Hit[]][] = q === '' ? [] : [
    ['对话', convs.list.filter(c => c.id !== MAIN_CONV && (hit(convTitle(c)) || hit(c.agent?.label ?? ''))).map(c => ({ key: c.id, text: convTitle(c), open: () => onOpen(c.id) }))],
    ['外部 AI', targets.filter(t => convs.ready && hit(names[t])).map(t => ({ key: t, text: names[t], open: () => { search(''); onBridge(t); } }))],
    ['任务', tasks.filter(t => hit(t.title)).map(t => ({ key: t.id, text: t.title, open: () => onTask(t.id) }))],
    ['产出', files.filter(f => hit(f.name)).map(f => ({ key: f.id, text: f.name, open: () => onFile(f.id) }))],
    ['定时', (Array.isArray(schedules) ? schedules : []).filter(s => hit(s.name)).map(s => ({ key: s.id, text: s.name, open: () => onSchedule(s.id) }))],
    ['线索', threads.flatMap(t => t.first_event_id !== null && hit(t.title) ? [{ key: t.id, text: t.title, open: () => onThread(t.first_event_id as string) }] : [])],
    ['设置', settings.find(hit).map(({ at, ...h }) => ({ ...h, open: () => onSettings(at) }))],
    // 要等 core 回来才有，放最后：来的时候不把上面的行挤走。
    ['消息', messages.hits.map(m => {
      // 收起来的对话切不过去：带去归档页，在那里恢复。
      const archived = m.conv !== MAIN_CONV && !convs.find(m.conv);
      return { key: m.event_id, wide: true as const, open: () => archived ? onSettings({ section: 'archive' }) : onMessage(m.event_id, m.conv),
        text: <MessageLine hit={m} archived={archived} who={speaker(m.conv, m.conv_title, m.actor)} q={q} /> };
    })],
  ];
  const hits = groups.filter(([, list]) => list.length > 0);
  // 结果按画出来的次序排成一列：「元」那一行（在结果里的话）、再是各组。↑ ↓ 在这一列里走，回车开当前项。
  const yuanHit = showYuan && q !== '';
  const options = [...(yuanHit ? [() => onOpen(MAIN_CONV)] : []), ...hits.flatMap(([, list]) => list.map(h => h.open))];
  const at = Math.min(active, options.length - 1);
  const optionId = (i: number) => `side-option-${i}`;
  const option = (i: number) => ({ id: optionId(i), role: 'option', 'aria-selected': i === at, 'data-active': i === at ? '' : undefined, onPointerEnter: () => setActive(i) });
  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step !== 0 && options.length > 0) {
      event.preventDefault();
      const next = (at + step + options.length) % options.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    }
    if (event.key === 'Enter') { event.preventDefault(); options[at]?.(); }
    // 有字时 Esc 先清空，不让它再去退右栏。
    if (event.key === 'Escape' && query !== '') { event.preventDefault(); search(''); }
  };
  let hitIndex = yuanHit ? 1 : 0;

  // 右键、长按开的也作废还没到点的悬停收起：刚从「＋」移开就在空白处右键，菜单不该开了又收。
  const openPlusMenu = (event?: MouseEvent, quiet = false) => { event?.preventDefault(); window.clearTimeout(hover.current); press.current.quiet = quiet; plusMenu.current?.showPopover(); };
  const onSpace = convs.ready ? openPlusMenu : undefined;
  const pickPlus = (run: () => void) => { plusMenu.current?.hidePopover(); run(); };
  // 鼠标停在「＋」上出菜单；离开钮和菜单后缓一下再收，好从钮移进菜单。触屏没有悬停，靠长按。
  const hoverThen = (event: PointerEvent, run: () => void, ms: number) => {
    window.clearTimeout(hover.current);
    if (event.pointerType === 'mouse') hover.current = window.setTimeout(run, ms);
  };
  const closeSoon = (event: PointerEvent) => hoverThen(event, () => plusMenu.current?.hidePopover(), HOVER_CLOSE_MS);
  // 长按「＋」出菜单；松手后浏览器补的那个 click 不再开旁聊。按下就取消还没到点的悬停，免得点完旁聊菜单又冒出来。
  const plus = {
    onPointerEnter: (event: PointerEvent) => hoverThen(event, () => openPlusMenu(undefined, true), HOVER_OPEN_MS),
    onPointerDown: () => {
      window.clearTimeout(hover.current);
      press.current.fired = false; press.current.timer = window.setTimeout(() => { press.current.fired = true; openPlusMenu(); }, LONG_PRESS_MS);
    },
    onPointerUp: () => window.clearTimeout(press.current.timer),
    onPointerLeave: (event: PointerEvent) => { window.clearTimeout(press.current.timer); closeSoon(event); },
    onClick: () => { if (press.current.fired) { press.current.fired = false; return; } pickPlus(onSide); },
    onContextMenu: openPlusMenu,
  };

  const zone = (list: ConversationView[], pinned: boolean) => <ul className="side-zone" data-drop-zone={pinned ? 'top' : 'bottom'} data-drop-empty={drag.empty(pinned) ? '' : undefined}>
    {list.map(c => <li key={c.id} data-drop-id={c.id} data-drop-line={drag.line(c.id, pinned)} data-dragging={drag.isDragged(c.id) ? '' : undefined}>
      <ConvItem view={c} current={conv} subs={sides.get(c.id) ?? []} folded={convs.folded(c.id)} onFold={on => convs.fold(c.id, on)} acts={acts} drag={drag.row(c.id, pinned)} />
    </li>)}
  </ul>;

  const pane: Pane = { prop: '--side-width', edge: 'right', min: SIDE_MIN, max: () => Math.min(SIDE_MAX, resize.room()), css: w => `${w}px`, set: resize.set, collapse: resize.collapse };

  return <nav ref={drawer} className="side" aria-label="侧边栏" data-mode={mode} inert={mode === 'collapsed'}>
    {mode === 'open' && <div className="side-resize" role="separator" aria-orientation="vertical" aria-label="左栏宽度" aria-valuemin={SIDE_MIN} aria-valuemax={SIDE_MAX} aria-valuenow={resize.width ?? undefined} tabIndex={0}
      onPointerDown={e => startResize(e, resize.board.current, pane)} onDoubleClick={() => resize.set(null)} onKeyDown={e => nudgeResize(e, pane)} />}
    <div className="side-top" data-drag="">
      {onToggle && <button type="button" className="icon-btn side-toggle" aria-label={label} title={label} onClick={onToggle}><Icon name="sidebar" /></button>}
    </div>
    <div className="side-find">
      <label className="side-search">
        <Icon name="search" />
        <input ref={searchInput} id="side-search" type="search" aria-label="搜索" placeholder="搜索" autoComplete="off" value={query} onChange={e => search(e.target.value)} onKeyDown={onSearchKey}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          role="combobox" aria-expanded={options.length > 0} aria-controls="side-results" aria-activedescendant={options.length > 0 ? optionId(at) : undefined} />
      </label>
      {convs.ready && <>
        <button type="button" className="icon-btn side-new" aria-label="旁聊" aria-haspopup="menu" aria-controls="side-plus-menu" style={{ anchorName: '--side-plus' } as CSSProperties} {...plus}><Icon name="plus" /></button>
        <div ref={plusMenu} id="side-plus-menu" popover="auto" className="menu" role="menu" aria-label="新建" style={{ positionAnchor: '--side-plus' } as CSSProperties}
          onPointerEnter={() => window.clearTimeout(hover.current)} onPointerLeave={closeSoon} onKeyDown={menuKeys} onToggle={event => menuToggled(event, !press.current.quiet)}>
          <button type="button" className="menu-item" role="menuitem" onClick={() => pickPlus(onSide)}>旁聊</button>
          {convs.agents.length > 0 && <button type="button" className="menu-item" role="menuitem" onClick={() => pickPlus(onNewConversation)}>新建对话</button>}
          {onNewBot && <button type="button" className="menu-item" role="menuitem" onClick={() => pickPlus(onNewBot)}>新建 bot</button>}
        </div>
      </>}
    </div>
    <div id="side-results" className="side-list" role={q !== '' ? 'listbox' : undefined} aria-label={q !== '' ? '搜索' : undefined} onContextMenu={onSpace}>
      {showYuan && <div className="side-item" data-fold={mainSides.length > 0 && q === '' ? '' : undefined}>
        <button type="button" className="side-row side-yuan" data-conv={MAIN_CONV} aria-current={currentMark(MAIN_CONV, conv, convs.folded(MAIN_CONV) ? mainSides : [])} onClick={() => onOpen(MAIN_CONV)} onContextMenu={e => e.stopPropagation()}
          {...yuanHit ? option(0) : {}}>
          <YuanAvatar state={avatar} size="row" animated={false} />
          <span className="side-row-main">
            <span className="side-row-line"><span className="side-row-name">{name}</span>{last?.at && <time className="side-row-time" dateTime={last.at}>{shortTime(last.at)}</time>}</span>
            <span className="side-row-line"><span className="side-row-sub">{last?.text}</span>
              {needsMe ? <span className="side-dot" data-tone="warn" aria-label="需要你" /> : unread && <span className="side-dot" aria-label="有新内容" />}</span>
          </span>
        </button>
        {mainSides.length > 0 && q === '' && <Fold folded={convs.folded(MAIN_CONV)} count={mainSides.length} onFold={on => convs.fold(MAIN_CONV, on)} />}
      </div>}
      {q === '' && <>
        {mainSides.length > 0 && !convs.folded(MAIN_CONV) && <SideRows list={mainSides} current={conv} acts={acts} />}
        {zone(top, true)}
        {convs.ready && <BridgeRows read={read} current={conv} open={onBridge} />}
      </>}
      {hits.map(([title, list]) => <section key={title} className="side-group" role="group" aria-label={title}>
        <h2 className="side-group-title">{title}</h2>
        {list.map(h => <button key={h.key} type="button" className="side-hit" data-wide={h.wide && ''} onClick={h.open} {...option(hitIndex++)}>{h.note === undefined ? h.text : <><span>{h.text}</span><span className="side-hit-note">{h.note}</span></>}</button>)}
      </section>)}
      {q !== '' && !showYuan && hits.length === 0 && messages.settled && <p className="side-empty">没有找到</p>}
    </div>
    {q === '' && (bottom.length > 0 || drag.crossing) && <section ref={lower} className="side-lower" aria-label="对话" onContextMenu={onSpace}>
      <h2 className="side-group-title">对话</h2>
      {zone(bottom, false)}
    </section>}
    <div className="side-dock">
      <button type="button" className="dock-btn" aria-label="设置" title="设置（⌘,）" onClick={() => onSettings()}><Icon name="settings" /><span>设置</span></button>
    </div>
  </nav>;
}
