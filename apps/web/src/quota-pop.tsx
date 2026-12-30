// 左栏底下的额度：一圈是元这会儿用的大脑还剩多少，点开是各家的小窗。小窗里指着图标看每周的；打开先摆上次读的，同时向各家现读。
import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent, PointerEvent, ReactNode, SyntheticEvent } from 'react';
import type { BrainResponse, BrainView, QuotaResponse, QuotaRow, QuotaWindow } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { menuKeys, menuToggled } from './menu.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { agoText, untilText } from './settings/usage-format.ts';
import type { Read } from './settings/use-settings.ts';
import { clockTime } from './thread-state.ts';
import { frontBrain } from './ui-state.ts';
import { WEEKDAYS } from './when.ts';

const API = '/api/settings/quota';
const DAY = 86400000;
// 现读完了还比这旧，就是那家没读到：写明是多久前的数。
const STALE = 10 * 60_000;
// 圈上的数旧到这份上才自己现读：要起各家的命令行，不能每句话都读。
const RING_STALE = 30 * 60_000;
type Span = 'short' | 'week';
const SPANS: Record<Span, { chip: string; badge: string; label: string }> = {
  short: { chip: '5h 限额', badge: '5h', label: '5 小时用量上限' },
  week: { chip: '每周限额', badge: '每周', label: '每周限额' },
};

/** 平时先看哪条：5 小时的；每周的用完了就先看每周的，5 小时还剩多少都用不了。 */
export const firstSpan = (row: QuotaRow): Span => !row.short || row.week && row.week.left_pct <= 0 ? 'week' : 'short';
/** 指着标题旁那枚签：不是某一行，是全部。 */
export const ALL = '*';
const canFlip = (row: QuotaRow) => row.short !== undefined && row.week !== undefined;
/** 这行是不是翻到了另一条。指着全部时都看每周的：本来就先看每周的那行不翻。 */
export const isFlipped = (row: QuotaRow, over: string | null, pinned: string[]): boolean =>
  canFlip(row) && (over === ALL ? firstSpan(row) === 'short' : row.id === over || pinned.includes(row.id));
/** 指着全部时会翻的那几行。 */
export const weekable = (rows: QuotaRow[]): string[] => rows.filter(r => isFlipped(r, ALL, [])).map(r => r.id);
export const toneOf = (left: number) => left <= 0 ? 'empty' : left <= 35 ? 'low' : left >= 80 ? 'full' : 'mid';

/** 哪天几点：今天、明天、一周内写周几，再远写日期。 */
export function resetDay(at: string, now = Date.now()): string {
  const date = new Date(at);
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / DAY);
  const day = days === 0 ? '今天' : days === 1 ? '明天' : days < 7 ? `周${WEEKDAYS[date.getDay()]}` : `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${day} ${clockTime(at)}`;
}
/** 5 小时的写还要多久；用完了的和每周的写到点的时刻。 */
export const resetText = (span: Span, w: QuotaWindow, now = Date.now()): string =>
  w.resets_at === null ? '' : span === 'short' && w.left_pct > 0 ? `${untilText(w.resets_at, now)}后重置` : `${resetDay(w.resets_at, now)} 重置`;

/** 这家大脑看哪一行：有几组额度的（Antigravity），看它现在的型号归哪组。 */
export function brainRow(rows: QuotaRow[], brain: BrainView): QuotaRow | undefined {
  const mine = rows.filter(r => r.id.split('/')[0] === brain.id);
  const id = (brain.brain_pick ?? brain.pick)?.model;
  const model = `${id} ${brain.models.find(m => m.id === id)?.label}`.toLowerCase();
  return mine.find(r => r.group?.toLowerCase().split(/\W+/).some(word => word !== 'and' && model.includes(word))) ?? mine[0];
}

/** beat 变一次就是元又说了一句，额度跟着动了。 */
export function QuotaPop({ read, brain, beat, onManage }: { read: Read; brain: BrainResponse | null; beat: string | null; onManage: () => void }) {
  const [data, setData] = useState<QuotaResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const reading = useRef(false);
  const pop = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string[]>([]);

  const load = async (path: string, init?: RequestInit) => {
    const r = await read(path, init).catch(() => null);
    if (!r?.ok) return null;
    const next = await r.json() as QuotaResponse;
    setData(next);
    return next;
  };
  const refresh = async () => {
    if (reading.current) return;
    reading.current = true; tried.current = Date.now(); setBusy(true);
    await load(API);
    await load(`${API}/refresh`, { method: 'POST' });
    reading.current = false; setBusy(false);
  };
  const toggled = (event: SyntheticEvent<HTMLElement>) => {
    menuToggled(event, false);
    if ((event.nativeEvent as ToggleEvent).newState === 'open') void refresh(); else { setOver(null); setPinned([]); }
  };
  const rows = data?.rows ?? [];
  const front = brain ? frontBrain(brain) : undefined;
  const mine = front && brainRow(rows, front);
  const span = mine && firstSpan(mine);
  const now = mine && span && mine[span];

  const [passed, setPassed] = useState(0);
  const resets = now?.resets_at ?? null;
  useEffect(() => {
    if (resets === null) return;
    const timer = setTimeout(() => setPassed(n => n + 1), Math.max(0, Date.parse(resets) - Date.now()) + 1000);
    return () => clearTimeout(timer);
  }, [resets]);
  const tried = useRef(0);
  useEffect(() => {
    if (!front) return;
    void load(API).then(next => {
      if (!next || front.kind !== 'cli' || Date.now() - tried.current < RING_STALE) return;
      const row = brainRow(next.rows, front);
      const at = row?.short?.read_at;
      if (at && Date.now() - Date.parse(at) < RING_STALE) return;
      void refresh();
    });
  }, [front?.id, beat, passed]);

  const all = weekable(rows);
  const allPinned = all.every(id => pinned.includes(id));
  const flipped = (row: QuotaRow) => isFlipped(row, over, pinned);
  const week = rows.some(r => all.includes(r.id) && flipped(r));
  const pin = (id: string) => { setOver(null); setPinned(list => list.includes(id) ? list.filter(x => x !== id) : [...list, id]); };
  const pinAll = () => { setOver(null); setPinned(allPinned ? [] : all); };

  return <>
    <button type="button" className="quota-dock" aria-label="额度" aria-haspopup="dialog" popoverTarget="quota-pop" title={now && span ? `${SPANS[span].label}剩余 ${Math.round(now.left_pct)}%，${resetText(span, now)}` : '额度'} style={{ anchorName: '--quota' } as CSSProperties}>
      <span className="quota-dock-text">
        {front && <span className="quota-dock-name">{front.label}</span>}
        {now && span ? <span className="quota-dock-left" data-tone={toneOf(now.left_pct)}>{SPANS[span].badge}剩 {Math.round(now.left_pct)}%</span>
          : mine?.balance && <span className="quota-dock-left" data-tone={mine.balance.empty ? 'empty' : undefined}>{mine.balance.text}</span>}
      </span>
      <Ring left={now?.left_pct}>{front ? <ProviderIcon {...front.icon && { icon: front.icon }} name={front.label} /> : <Icon name="usage" />}</Ring>
    </button>
    <div ref={pop} id="quota-pop" popover="auto" className="quota" role="dialog" aria-label="模型额度" aria-busy={busy} style={{ positionAnchor: '--quota' } as CSSProperties} onToggle={toggled}>
      <header className="quota-head">
        <h2 className="quota-title">模型额度</h2>
        {all.length > 0 ? <button type="button" className="quota-chip" data-week={week ? '' : undefined} aria-label="全部看每周限额" aria-pressed={allPinned} onClick={pinAll} {...hovering(on => setOver(on ? ALL : null))}>{SPANS[week ? 'week' : 'short'].chip}</button>
          : rows.some(r => r.short || r.week) && <span className="quota-chip">{SPANS[rows.some(r => firstSpan(r) === 'short') ? 'short' : 'week'].chip}</span>}
        {busy ? <span className="quota-hint" role="status"><Icon name="refresh" />正在刷新</span>
          : all.length > 0 && <span className="quota-hint">悬停图标看周限额</span>}
      </header>
      {rows.length > 0 ? <ul className="quota-rows">
        {rows.map(row => <Row key={row.id} row={row} busy={busy} flipped={flipped(row)} pinned={pinned.includes(row.id)} onOver={on => setOver(on ? row.id : null)} onPin={() => pin(row.id)} />)}
      </ul> : !busy && <p className="quota-none">{data ? '没有读到额度' : '读取失败'}</p>}
      <footer className="quota-foot">
        {data && data.topups.length > 0 && <TopUp list={data.topups} />}
        <button type="button" className="quota-manage" onClick={() => { pop.current?.hidePopover(); onManage(); }}>管理用量<Icon name="chevron" /></button>
      </footer>
    </div>
  </>;
}

/** 一圈剩多少，中间是大脑的图标；没有额度的（按量付费、没读到）只有底圈。 */
function Ring({ left, children }: { left: number | undefined; children: ReactNode }) {
  return <span className="quota-ring" data-tone={left === undefined ? undefined : toneOf(left)}>
    <svg viewBox="0 0 28 28" aria-hidden="true">
      <circle cx="14" cy="14" r="12.5" pathLength="100" />
      {left !== undefined && left > 0 && <circle className="quota-arc" cx="14" cy="14" r="12.5" pathLength="100" strokeDasharray={`${left} 100`} />}
    </svg>
    {children}
  </span>;
}

/** 鼠标指着或键盘走到时算指着；手指点一下不算，点是钉住。 */
const hovering = (onOver: (on: boolean) => void) => ({
  onPointerEnter: (e: PointerEvent) => { if (e.pointerType === 'mouse') onOver(true); }, onPointerLeave: () => onOver(false),
  onFocus: (e: FocusEvent<HTMLElement>) => { if (e.currentTarget.matches(':focus-visible')) onOver(true); }, onBlur: () => onOver(false),
});

function Row({ row, busy, flipped, pinned, onOver, onPin }: { row: QuotaRow; busy: boolean; flipped: boolean; pinned: boolean; onOver: (on: boolean) => void; onPin: () => void }) {
  const first = firstSpan(row);
  const other: Span = first === 'short' ? 'week' : 'short';
  const both = canFlip(row);
  const span = flipped ? other : first;
  const w = row[span];
  const icon = <ProviderIcon {...row.icon && { icon: row.icon }} name={row.label} />;
  const name = row.group ? `${row.label} ${row.group}` : row.label;
  return <li className="quota-row" data-flipped={flipped ? '' : undefined}>
    {both ? <button type="button" className="quota-icon" aria-label={`${name}：看${SPANS[other].label}`} aria-pressed={pinned} onClick={onPin} {...hovering(onOver)}>{icon}</button>
      : <span className="quota-icon">{icon}</span>}
    <div className="quota-body">
      <div className="quota-line">
        <span className="quota-name">{row.label}</span>
        {row.group && <span className="quota-group" title={row.group}>{row.group}</span>}
        {w && <span className="quota-badge">{SPANS[span].badge}</span>}
        {w ? <span className="quota-left" data-tone={toneOf(w.left_pct)}>剩余 {Math.round(w.left_pct)}%</span>
          : <span className="quota-left" data-tone={row.balance?.empty ? 'empty' : undefined}>{row.balance?.text ?? (busy ? '读取中' : '读取失败')}</span>}
      </div>
      {w && <div className="quota-bar" aria-hidden="true"><i data-tone={toneOf(w.left_pct)} style={{ '--left': w.left_pct / 100 } as CSSProperties} /></div>}
      <div className="quota-line quota-sub">
        <span>{!w ? '账户余额' : Date.now() - Date.parse(w.read_at) > STALE ? `${agoText(w.read_at)}读取` : SPANS[span].label}</span>
        {w && <span className="quota-reset">{resetText(span, w)}</span>}
      </div>
    </div>
  </li>;
}

/** 额度各家自己卖：点开挑一家，去它的页面。 */
function TopUp({ list }: { list: QuotaResponse['topups'] }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  // React 里 toggle 会冒泡：不拦住，小窗会把这张菜单的开合当成自己的，钉住的全松开。
  const toggled = (event: SyntheticEvent<HTMLElement>) => { event.stopPropagation(); menuToggled(event); };
  return <>
    <button type="button" className="quota-add" aria-haspopup="menu" popoverTarget={id} style={{ anchorName: '--quota-add' } as CSSProperties}>添加额度</button>
    <div ref={menu} id={id} popover="auto" className="menu quota-menu" role="menu" aria-label="添加额度" style={{ positionAnchor: '--quota-add' } as CSSProperties} onKeyDown={menuKeys} onToggle={toggled}>
      {list.map(t => <a key={t.label} className="menu-item" role="menuitem" href={t.url} target="_blank" rel="noopener noreferrer" onClick={() => menu.current?.hidePopover()}>
        <span className="menu-label">{t.label}</span><Icon name="external" />
      </a>)}
    </div>
  </>;
}
