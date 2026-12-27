// 从本机应用里挑：像访达的「应用程序」，有图标、能搜、能连着点几个。点一下加入，再点一下移除。
import { useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import type { ComputerApp, ComputerAppsResponse } from '@yuan/shared';
import { Icon } from '../icon.tsx';
import { COMPUTER_API } from './computer.tsx';
import type { SettingsContext } from './sheet.tsx';

/** 应用的真图标；取不到就写名字头一个字。 */
export function AppIcon({ app }: { app: ComputerApp }) {
  const [failed, setFailed] = useState(false);
  return <span className="app-icon" aria-hidden="true">{failed ? <span className="app-icon-word">{Array.from(app.name)[0]}</span>
    : <img src={`${COMPUTER_API}/apps/${encodeURIComponent(app.bundle)}/icon`} alt="" loading="lazy" onError={() => setFailed(true)} />}</span>;
}

export function AppPicker({ read, picked, onToggle }: { read: SettingsContext['read']; picked: ComputerApp[]; onToggle: (app: ComputerApp) => void }) {
  const id = useId();
  const anchor = `--apps-${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const [apps, setApps] = useState<ComputerAppsResponse['apps'] | string | null>(null);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null); const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void read(`${COMPUTER_API}/apps`).then(async r => { const v = await r.json() as ComputerAppsResponse & { error?: string }; if (live) setApps(r.ok ? v.apps : v.error ?? '应用列表读取失败'); });
    return () => { live = false; };
  }, [open, read]);
  const q = query.trim().toLowerCase();
  const has = (bundle: string) => picked.some(a => a.bundle === bundle);
  // 开着的多半就是想找的，排前面。
  const shown = Array.isArray(apps) ? apps.filter(a => !q || a.name.toLowerCase().includes(q) || a.bundle.toLowerCase().includes(q)).sort((a, b) => Number(b.running) - Number(a.running)) : [];
  useEffect(() => { list.current?.children[at]?.scrollIntoView({ block: 'nearest' }); }, [at]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) { event.preventDefault(); if (shown.length) setAt((at + step + shown.length) % shown.length); return; }
    const app = shown[at];
    if (event.key === 'Enter') { event.preventDefault(); if (app) onToggle({ bundle: app.bundle, name: app.name }); }
  };
  return <>
    <button type="button" className="set-add" popoverTarget={id} aria-haspopup="dialog" aria-expanded={open} style={{ anchorName: anchor } as CSSProperties}>
      <span className="set-add-mark"><Icon name="plus" /></span>添加应用
    </button>
    <div id={id} popover="auto" className="menu app-picker" role="dialog" aria-label="选择应用" style={{ positionAnchor: anchor } as CSSProperties}
      onToggle={e => { const on = (e.nativeEvent as ToggleEvent).newState === 'open'; setOpen(on); if (on) { setQuery(''); setAt(0); input.current?.focus(); } }}>
      <label className="app-search"><Icon name="search" /><input ref={input} role="combobox" aria-expanded={shown.length > 0} aria-controls={`${id}-list`} aria-activedescendant={shown[at] ? `${id}-${at}` : undefined} aria-label="搜索应用" placeholder="搜索应用"
        autoComplete="off" spellCheck={false} value={query} onChange={e => { setQuery(e.target.value); setAt(0); }} onKeyDown={onKeyDown} /></label>
      <ul ref={list} id={`${id}-list`} className="app-list" role="listbox" aria-label="本机应用" aria-multiselectable="true">
        {shown.map((a, i) => <li key={a.bundle} id={`${id}-${i}`} role="option" aria-selected={has(a.bundle)} className="app-option" data-at={i === at ? '' : undefined} data-app-option={a.bundle}
          onPointerMove={() => setAt(i)} onClick={() => onToggle({ bundle: a.bundle, name: a.name })}>
          <AppIcon app={a} /><span className="app-name">{a.name}</span>{a.running && <span className="app-note">已打开</span>}<span className="app-check"><Icon name="check" /></span>
        </li>)}
      </ul>
      {apps === null ? <p className="menu-note" role="status">正在读取</p> : typeof apps === 'string' ? <p className="menu-note" role="alert">{apps}</p> : shown.length === 0 && <p className="menu-note" role="status">没有找到「{query.trim()}」</p>}
    </div>
  </>;
}
