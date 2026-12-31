// 选择面板：左栏是浏览器，右边是它的 Profile，一人一格；挑中的头像长到中间，接着连，连上了自己收回去。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { BrowserProfileAction, BrowserResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { imeKey } from '../ime.ts';
import type { ProfileActs } from './browser-profile.tsx';
import { BrowserIcon, Face, InstallClip, Mail, StatusWord, Unfold, isCalm, toneOf, type Option, type Profile, type Status } from './browser-profile-parts.tsx';
import { Why } from './parts.tsx';

const OWN = '';

export function ProfilePanel({ start, profile, login, on, why, setWhy, quiet, linking, acts, pick, link, onClose, onDone }: {
  start: 'grid' | 'link'; profile: Profile; login: BrowserResponse['window']; on: boolean; why: string | null; setWhy: (why: string | null) => void; quiet: boolean; linking: boolean;
  acts: ProfileActs; pick: (id: string | null) => Promise<boolean>; link: (action: BrowserProfileAction) => void; onClose: () => void; onDone: () => void;
}) {
  const { value, options, browsers, status } = profile;
  const now = options.find(o => o.id === value); const own = options.find(o => o.id === null);
  const root = useRef<HTMLDivElement>(null); const input = useRef<HTMLInputElement>(null); const back = useRef<HTMLButtonElement>(null);
  const [side, setSide] = useState(start);
  const [picked, setRail] = useState(now?.group ?? browsers[0]?.name ?? OWN);
  const [query, setQuery] = useState('');
  // 正在换成哪个；undefined 是没在换。
  const [going, setGoing] = useState<string | null>(); const [opening, setOpening] = useState(false);
  const at = status ? side : 'grid';
  // 刷新后那个浏览器可能没了。
  const rail = browsers.some(b => b.name === picked) ? picked : OWN;
  const q = query.trim().toLowerCase();
  const found = options.filter(o => o.group && (!q || `${o.label} ${o.email ?? ''} ${o.group}`.toLowerCase().includes(q)));
  const shown = q ? found : found.filter(o => o.group === rail);

  // 换页后焦点跟过去：进去落在「返回」上，退回来落在选中的那格，刚打开落在搜索里。
  const cellNext = useRef(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const cell = root.current?.querySelector<HTMLElement>('.pf-who[aria-checked="true"]');
      if (at === 'link') { back.current?.focus({ preventScroll: true }); return; }
      cell?.scrollIntoView({ block: 'nearest' });
      (cellNext.current && cell ? cell : input.current)?.focus({ preventScroll: true });
      cellNext.current = false;
    });
    return () => cancelAnimationFrame(frame);
  }, [at]);

  // 头像从格子里长到中间那个大的。中间那一页自己也在滑进来，它此刻偏了多少要扣掉。
  const flyFrom = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = flyFrom.current; flyFrom.current = null;
    if (id === null || at !== 'link' || isCalm()) return;
    const small = root.current?.querySelector(`[data-profile="${CSS.escape(id)}"] > .pf-face`); const big = root.current?.querySelector('.pf-halo > .pf-face'); const pane = big?.closest('.pf-pane');
    if (!small || !big || !pane) return;
    const from = small.getBoundingClientRect(); const to = big.getBoundingClientRect(); const slid = new DOMMatrix(getComputedStyle(pane).transform).e;
    big.animate([{ transform: `translate(${from.x + from.width / 2 - (to.x - slid) - to.width / 2}px, ${from.y + from.height / 2 - to.y - to.height / 2}px) scale(${from.width / to.width})` }, { transform: 'none' }],
      { duration: 420, easing: 'cubic-bezier(.32, .72, 0, 1)' });
  }, [at]);

  // 连上了停一秒给人看见，再收回去。
  const finish = useRef(onDone);
  finish.current = onDone;
  const linked = at === 'link' && status?.ok === true;
  useEffect(() => {
    if (!linked) return;
    const timer = window.setTimeout(() => finish.current(), 1000);
    return () => window.clearTimeout(timer);
  }, [linked]);

  const turn = (name: string) => { setWhy(null); setRail(name); setQuery(''); setSide('grid'); };
  const goBack = () => { cellNext.current = true; turn(now?.group ?? rail); };
  const choose = async (o: Option) => {
    if (going !== undefined) return;
    if (o.id === value) {
      if (status?.ok) { onClose(); return; }
      if (status?.action?.id === 'connect' && !quiet) link('connect');
    } else {
      setGoing(o.id);
      const ok = await pick(o.id);
      setGoing(undefined);
      if (!ok) return;
      // 独立环境不用连；元的浏览器关着时只存下来。
      if (o.id === null || !on) { onDone(); return; }
    }
    flyFrom.current = o.id;
    setSide('link');
  };
  const openWindow = async () => {
    setOpening(true); setWhy(null);
    const failed = await acts.window(true);
    setOpening(false);
    if (failed === null) onClose(); else setWhy(failed);
  };

  // Esc 一层一层退：清搜索、回格子、关面板。焦点掉在 body 上时也算，所以挂在 window 上；拦下来就不会连设置一起关。
  const escape = useRef(() => {});
  escape.current = () => { if (at === 'link') goBack(); else if (query) setQuery(''); else onClose(); };
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || imeKey(e)) return;
      e.preventDefault();
      escape.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const close = <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="close" /></button>;
  const tab = (name: string, icon: ReactNode, label: string, count?: number) => <button key={name} type="button" aria-current={(at === 'link' ? now?.group === name : !q && rail === name) || undefined} onClick={() => turn(name)}>
    {icon}<span className="pf-rail-name">{label}</span>{count !== undefined && <span className="pf-rail-count">{count}</span>}
  </button>;
  const grid = (list: Option[], label: string) => <div className="pf-grid" role="radiogroup" aria-label={label}>
    {list.map(o => <button key={o.id} type="button" className="pf-who" role="radio" aria-checked={o.id === value} aria-label={[o.label, o.email].filter(Boolean).join(' ')} aria-busy={o.id === going || undefined}
      data-profile={o.id} tabIndex={o === (shown.find(x => x.id === value) ?? shown[0]) ? 0 : -1} onClick={() => void choose(o)}>
      <Face option={o} options={options} size="cell">{o.id === value && <i className="pf-tick"><Icon name="check" /></i>}</Face>
      <span className="pf-who-text"><span className="pf-who-name">{o.label}</span>{o.email && <span className="pf-who-mail"><Mail text={o.email} /></span>}</span>
    </button>)}
  </div>;
  return <div ref={root} className="pf-panel">
    <nav className="pf-rail" aria-label="浏览器">
      {own && tab(OWN, <Face option={own} options={options} size="rail" />, own.label)}
      {browsers.map(b => tab(b.name, <BrowserIcon app={b} />, b.name, found.filter(o => o.group === b.name).length))}
    </nav>
    <div className="pf-panes">
      <div className="pf-pane" data-pane="grid" inert={at !== 'grid'} onKeyDown={walk}>
        <div className="pf-head">
          {browsers.length > 0 && <label className="side-search"><Icon name="search" /><input ref={input} type="search" aria-label={`搜索 ${profile.label}`} placeholder="搜索" autoComplete="off" spellCheck={false} value={query} onChange={e => { setQuery(e.target.value); setWhy(null); }} /></label>}
          <Refresh label={profile.refresh} onRefresh={() => acts.refresh().then(setWhy)} />{close}
        </div>
        <Why text={at === 'grid' ? why : null} />
        {rail === OWN && !q ? own && <div className="pf-solo"><div className="pf-solo-in">
          <Face option={own} options={options} size="big" live />
          <p className="pf-solo-name">{own.label}</p>{own.note && <p className="pf-solo-mail">{own.note}</p>}
          {value !== null ? <div className="pf-solo-act"><Act primary busy={going === null} onClick={() => void choose(own)}>使用</Act></div>
            : on && login?.action && !login.open && <div className="pf-solo-act"><Act busy={opening} onClick={() => void openWindow()}>{login.action}</Act></div>}
        </div></div>
          : <div key={q ? 'q' : rail} className="pf-list">
            {q ? browsers.map(b => ({ b, list: shown.filter(o => o.group === b.name) })).filter(({ list }) => list.length > 0).map(({ b, list }) => <div key={b.name}>
              <div className="pf-grid-title" aria-hidden="true"><BrowserIcon app={b} />{b.name}</div>{grid(list, b.name)}
            </div>) : grid(shown, rail)}
            {shown.length === 0 && <p className="pf-none" role="status">没有找到「{query.trim()}」</p>}
          </div>}
      </div>
      <div className="pf-pane" data-pane="link" inert={at !== 'link'}>
        <div className="pf-head"><button ref={back} type="button" className="icon-btn" aria-label="返回" title="返回" onClick={goBack}><Icon name="back" /></button>{close}</div>
        {now && status && <Linking option={now} profile={profile} status={status} quiet={quiet} busy={linking} why={at === 'link' ? why : null} link={link} />}
      </div>
    </div>
  </div>;
}

/** 中间那个大头像：一圈进度，下面名字、状态；差哪一步就写哪一步。 */
function Linking({ option, profile, status, quiet, busy, why, link }: { option: Option; profile: Profile; status: Status; quiet: boolean; busy: boolean; why: string | null; link: (action: BrowserProfileAction) => void }) {
  const tone = toneOf(status, quiet);
  const mark = tone === 'ok' || tone === 'run' ? 'ok' : status.action?.id === 'install' ? 'warn' : undefined;
  const action = quiet ? undefined : status.action;
  // 收起来的那一下，字还得在。
  const told = useLast(status.hint === undefined ? undefined : status); const last = useLast(action);
  return <div className="pf-solo"><div className="pf-solo-in">
    <div className="pf-halo" data-tone={tone} data-step={mark}>
      <svg viewBox="0 0 106 106" aria-hidden="true"><circle className="halo-track" cx="53" cy="53" r="51" /><circle className="halo-arc" cx="53" cy="53" r="51" pathLength="100" /></svg>
      <Face option={option} options={profile.options} size="big" />
      <span key={mark ?? ''} className="pf-halo-mark" data-mark={mark}>{mark ? <Icon name={mark === 'ok' ? 'check' : 'puzzle'} /> : <BrowserIcon app={profile.browsers.find(b => b.name === option.group)} />}</span>
    </div>
    <p className="pf-solo-name">{option.label}</p><p className="pf-solo-mail">{option.email ? <Mail text={option.email} /> : option.group}</p>
    <div className="pf-solo-status"><StatusWord status={status} quiet={quiet} /></div>
    <Unfold open={status.hint !== undefined}><div className="pf-how">{told?.install && <InstallClip />}<p className="set-steps">{told?.hint}</p></div></Unfold>
    <Unfold open={action !== undefined}><div className="pf-solo-act">{last && <Act primary busy={busy} onClick={() => link(last.id)}>{last.label}</Act>}</div></Unfold>
    <Why text={why} />
  </div></div>;
}

/** 忙的时候不用 disabled：焦点会掉。 */
function Act({ primary, busy, onClick, children }: { primary?: boolean; busy: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" className={primary ? 'btn btn-primary' : 'btn'} aria-disabled={busy || undefined} aria-busy={busy || undefined} onClick={() => { if (!busy) onClick(); }}>{busy && <i className="spin-ring" aria-hidden="true" />}{children}</button>;
}

/** 重新扫一遍本机。图标转满一圈才停：扫得快，不然点了看不出动过。 */
function Refresh({ label, onRefresh }: { label: string; onRefresh: () => Promise<void> }) {
  const [reading, setReading] = useState(false); const [turning, setTurning] = useState(false);
  const refresh = async () => { if (reading) return; setReading(true); setTurning(true); await onRefresh(); setReading(false); };
  return <button type="button" className="icon-btn pf-refresh" aria-label={label} title={label} aria-busy={reading || undefined} data-turning={turning ? '' : undefined}
    onClick={() => void refresh()} onAnimationIteration={() => { if (!reading) setTurning(false); }} onAnimationEnd={() => setTurning(false)}><Icon name="refresh" /></button>;
}

function useLast<T>(now: T | undefined): T | undefined {
  const [last, setLast] = useState(now);
  if (now !== undefined && now !== last) setLast(now);
  return now ?? last;
}

/** 方向键：左右挨个走，上下去隔壁那排最近的一格；第一排再往上回到搜索。 */
function walk(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step || imeKey(e)) return;
  const cells = [...e.currentTarget.querySelectorAll<HTMLElement>('.pf-who')];
  const input = e.currentTarget.querySelector('input');
  const at = cells.findIndex(c => c === e.target);
  const upDown = e.key === 'ArrowDown' || e.key === 'ArrowUp';
  if (at < 0 && !(e.target === input && e.key === 'ArrowDown')) return;
  e.preventDefault();
  const here = cells[at]?.getBoundingClientRect();
  let next: HTMLElement | null | undefined = at < 0 ? cells.find(c => c.tabIndex === 0) : cells[at + step];
  if (here && upDown) {
    const rows = cells.map(cell => ({ cell, box: cell.getBoundingClientRect() })).filter(({ box }) => (box.top - here.top) * step > 1);
    const near = Math.min(...rows.map(({ box }) => Math.abs(box.top - here.top)));
    next = rows.filter(({ box }) => Math.abs(box.top - here.top) < near + 1).sort((a, b) => Math.abs(a.box.left - here.left) - Math.abs(b.box.left - here.left))[0]?.cell ?? (step < 0 ? input : null);
  }
  next?.focus({ preventScroll: true });
  next?.scrollIntoView({ block: 'nearest' });
}
