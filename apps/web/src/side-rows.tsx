import { useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import type { ConversationView } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { Avatar } from './avatar.tsx';
import { convTitle, folderName } from './conversations.ts';
import { Icon } from './icon.tsx';
import { menuKeys, menuToggled } from './menu.tsx';
import { clockTime } from './thread-state.ts';
import { convMood } from './ui-state.ts';
import { WEEKDAYS } from './when.ts';

const DAY = 86_400_000;
/** 行尾的时间，越短越好，右缘才齐：今天几点几分、昨天、周几，满一周写 12/24，往年的带上年份。 */
export const shortTime = (at: string, now = Date.now()) => {
  const date = new Date(at);
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  if (days <= 0) return clockTime(at);
  if (days === 1) return '昨天';
  if (days < 7) return `周${WEEKDAYS[date.getDay()]}`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${date.getFullYear()}/${day}`;
};

/** 一行能做的事；pin 只有直连对话有。 */
export type RowActs = {
  open: (id: string) => void;
  rename: (id: string, title: string) => Promise<void>;
  archive: (view: ConversationView) => Promise<void>;
  pin: (id: string, pinned: boolean) => Promise<void>;
  unread: (view: ConversationView) => boolean;
};

/** 眼前这条标 page；它折在哪一行下面，就由那一行代它亮着，不然左栏里看不出自己在哪。 */
export const currentMark = (id: string, current: string, hidden: ConversationView[]) =>
  current === id ? 'page' : hidden.some(c => c.id === current) ? 'true' : undefined;

type Drag = { onPointerDown: (e: PointerEvent<HTMLElement>) => void; onClickCapture: (e: MouseEvent) => void; onKeyDown: (e: KeyboardEvent) => void };

/** 一条直连对话和挂在它下面的旁聊。 */
export function ConvItem({ view, current, subs, folded, onFold, acts, drag }: {
  view: ConversationView; current: string; subs: ConversationView[]; folded: boolean; onFold: (on: boolean) => void;
  acts: RowActs; drag: Drag;
}) {
  const sub = view.doing ?? view.last?.text ?? (view.agent ? folderName(view.agent.cwd) : '');
  return <>
    <Row view={view} mark={currentMark(view.id, current, folded ? subs : [])} acts={acts} drag={drag} fold={subs.length > 0 ? { folded, count: subs.length, onFold } : null}>
      <Avatar name={view.agent?.label ?? convTitle(view)} size="row" mood={convMood(view)} dot={view.status === 'running' ? 'run' : null} />
      <span className="side-row-main">
        <span className="side-row-line"><span className="side-row-name">{convTitle(view)}</span>{view.last && <time className="side-row-time" dateTime={view.last.at}>{shortTime(view.last.at)}</time>}</span>
        <span className="side-row-line"><span className="side-row-sub">{sub}</span>{acts.unread(view) && <span className="side-dot" aria-label="有新内容" />}</span>
      </span>
    </Row>
    {subs.length > 0 && !folded && <SideRows list={subs} current={current} acts={acts} />}
  </>;
}

/** 旁聊：缩进挂在上一级下面，一行只有标题和两个点。 */
export function SideRows({ list, current, acts }: { list: ConversationView[]; current: string; acts: RowActs }) {
  return <ul className="side-subs">
    {list.map(c => <li key={c.id} className="side-sub">
      <Row view={c} mark={currentMark(c.id, current, [])} acts={acts} drag={null} fold={null}>
        <span className="side-row-name">{convTitle(c)}</span>
        {c.status === 'running' && <span className="side-dot" data-run="" aria-label="运行中" />}
        {acts.unread(c) && <span className="side-dot" aria-label="有新内容" />}
      </Row>
    </li>)}
  </ul>;
}

/** 一行的壳：点了打开；右键或「⋯」出菜单（改名、固定或放回、归档要点两下）；改名就地换成输入框。 */
function Row({ view, mark, acts, drag, fold, children }: {
  view: ConversationView; mark: ReturnType<typeof currentMark>; acts: RowActs; drag: Drag | null;
  fold: { folded: boolean; count: number; onFold: (on: boolean) => void } | null; children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  const anchor = `--conv-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const title = convTitle(view);
  // 没改成也收起改名框，行上照旧名字，下面说一句。
  const act = (run: () => Promise<void>) => { setError(''); void run().then(() => setEditing(null), (e: unknown) => { setEditing(null); setError(e instanceof Error ? e.message : String(e)); }); };
  const pick = (run: () => void) => { menu.current?.hidePopover(); run(); };
  return <div className="side-item" data-kind={view.kind} data-fold={fold ? '' : undefined} {...drag ? { onPointerDown: drag.onPointerDown, onClickCapture: drag.onClickCapture } : {}}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setConfirm(false); menu.current?.showPopover(); }}>
    {editing === null
      ? <button type="button" className="side-row" data-conv={view.id} aria-current={mark}
        onClick={() => acts.open(view.id)} onKeyDown={drag?.onKeyDown}>{children}</button>
      : <input className="field side-rename" aria-label="新名字" value={editing} autoFocus onChange={e => setEditing(e.target.value)}
        onKeyDown={e => {
          if (imeKey(e)) return;
          if (e.key === 'Enter') { e.preventDefault(); act(() => acts.rename(view.id, editing.trim())); }
          if (e.key === 'Escape') { e.preventDefault(); setEditing(null); setError(''); }
        }} />}
    <button type="button" className="icon-btn side-more" aria-label={`${title}的菜单`} aria-haspopup="menu" popoverTarget={id} style={{ anchorName: anchor } as CSSProperties} onClick={() => setConfirm(false)}><Icon name="more" /></button>
    <div ref={menu} id={id} popover="auto" className="menu side-menu" role="menu" aria-label={title} style={{ positionAnchor: anchor } as CSSProperties}
      onKeyDown={menuKeys} onToggle={event => menuToggled(event)}>
      <button type="button" className="menu-item" role="menuitem" onClick={() => pick(() => setEditing(view.title))}>改名</button>
      {view.kind === 'agent' && <button type="button" className="menu-item" role="menuitem" onClick={() => pick(() => act(() => acts.pin(view.id, !view.pinned)))}>{view.pinned ? '放回下面' : '固定到上面'}</button>}
      <button type="button" className="menu-item" role="menuitem" data-danger={confirm ? '' : undefined}
        onClick={() => { if (!confirm) { setConfirm(true); return; } menu.current?.hidePopover(); act(() => acts.archive(view)); }}>{confirm ? '确认归档' : '归档'}</button>
    </div>
    {fold && <Fold {...fold} />}
    {error && <p className="form-error side-error" role="alert">{error}</p>}
  </div>;
}

/** 第二行末尾的折叠钮：折着是一枚写着条数的小签；展开着树线已经说明了，指针停在行上才出箭头。 */
export function Fold({ folded, count, onFold }: { folded: boolean; count: number; onFold: (on: boolean) => void }) {
  return <button type="button" className="side-fold" aria-expanded={!folded} aria-label={folded ? '展开旁聊' : '折起旁聊'} onClick={() => onFold(!folded)}>
    {folded && <span className="side-count">{count}</span>}<Icon name="chevron" />
  </button>;
}
