// 设置 → 模型 → 添加提供方：上面挑一家（本机扫到的、预置的 API、自定义 API），下面从 ACP 登记处加，或者填一条本机 ACP 命令。
// 本机的点「连接」就连上；API 的点「下一步」进表单填密钥。加成了直接落到那家自己的页。
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import type { BrainId, BrainResponse, RegistryAgent, RegistryResponse } from '@yuan/shared';
import type { Added, Brain } from './brain.tsx';
import { Icon } from './icon.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { Why } from './settings/parts.tsx';

// 两列、三列都排得满。
const FOLD = 6;
type Tile = { key: string; label: string; badge?: string; icon?: string; found?: BrainId };

/** onOpen 推下一页（API 的表单）；onLand 换掉整摞落到那家的页，null 是回模型页。 */
export function AddProviderPage({ brain, data, onBack, onOpen, onLand }: {
  brain: Brain; data: BrainResponse; onBack: () => void; onOpen: (page: string) => void; onLand: (page: BrainId | null) => void;
}) {
  const ready = data.found.filter(a => a.via);
  const tiles: Tile[] = [
    ...ready.map(a => ({ key: `agent:${a.id}`, label: a.label, badge: a.via, icon: a.icon, found: a.id })),
    ...data.presets.map(p => ({ key: `preset:${p.id}`, label: p.label, badge: 'API' })),
    { key: 'custom', label: '自定义 API' },
  ];
  const [chosen, setChosen] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState(false);
  const [busy, setBusy] = useState<'one' | 'all' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tile = tiles.find(t => t.key === chosen);
  const shown = unfolded ? tiles : tiles.slice(0, FOLD);
  const land = (r: Added) => { if ('error' in r) setError(r.error); else onLand(r.id); };
  const connect = async (id: BrainId) => {
    setBusy('one'); setError(null);
    const why = await brain.connect(id);
    setBusy(null);
    if (why === null) onLand(id); else setError(why);
  };
  const connectAll = async () => {
    setBusy('all'); setError(null);
    const why = await brain.connectAll(ready.map(a => a.id));
    setBusy(null);
    if (why === null) onLand(null); else setError(why);
  };
  const next = () => {
    if (!tile) return;
    if (tile.found) void connect(tile.found);
    else onOpen(tile.key === 'custom' ? 'new' : `new:${tile.key.slice('preset:'.length)}`);
  };
  return <section className="thread prov-add-page" aria-label="添加提供方" data-model-page="add">
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">添加提供方</span></h2></div>
    </header>
    <div className="thread-body form">
      {ready.length >= 2 && <div className="label-row prov-tiles-head">
        <span className="form-label">本机还有 {ready.length} 家</span>
        <button type="button" className="link-btn link-accent group-act" disabled={busy !== null} onClick={() => void connectAll()}>{busy === 'all' ? '连接中' : '全部连接'}</button>
      </div>}
      <div className="prov-tiles" role="radiogroup" aria-label="提供方">
        {shown.map(t => <button key={t.key} type="button" className="prov-tile" role="radio" aria-checked={t.key === chosen} data-tile={t.key} data-found={t.found}
          onClick={() => { setChosen(t.key); setError(null); }}>
          {t.key === 'custom' ? <span className="prov-icon" aria-hidden="true"><Icon name="plus" /></span> : <ProviderIcon icon={t.icon} name={t.label} />}
          <span className="prov-tile-name">{t.label}</span>
          {t.badge && <span className="prov-badge">{t.badge}</span>}
          <span className="prov-tile-check"><Icon name="check" /></span>
        </button>)}
      </div>
      {tiles.length > FOLD && <button type="button" className="link-btn prov-fold" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>{unfolded ? '收起' : '展开'}</button>}
      <Registry brain={brain} onAdded={land} />
    </div>
    <footer className="prov-bar">
      {error && <p className="form-error prov-bar-error" role="alert">{error}</p>}
      <button type="button" className="btn" onClick={onBack}>取消</button>
      {tile && <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={next}>
        {tile.found ? busy === 'one' ? '连接中' : `连接 ${tile.label}` : '下一步'}
      </button>}
    </footer>
  </section>;
}

/** ACP 登记处：搜、点「添加」；登记处里没有的，填一条本机命令。 */
function Registry({ brain, onAdded }: { brain: Brain; onAdded: (r: Added) => void }) {
  const [list, setList] = useState<RegistryResponse | null>(null);
  const [query, setQuery] = useState('');
  const [local, setLocal] = useState(false);
  const { registry } = brain;
  useEffect(() => { void registry().then(setList); }, [registry]);
  const q = query.trim().toLowerCase();
  const hits = list?.agents.filter(a => !q || `${a.name}\n${a.description}`.toLowerCase().includes(q)) ?? [];
  return <>
    <div className="prov-divider" role="separator"><span>或从 ACP 登记处选</span></div>
    <div className="prov-reg-head">
      <label className="mcp-search">
        <Icon name="search" />
        <input type="search" aria-label="搜 agent" placeholder="搜 agent" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } }} />
      </label>
      <button type="button" className="btn btn-soft" aria-expanded={local} onClick={() => setLocal(!local)}>本机 ACP 命令</button>
    </div>
    {local && <LocalAgent brain={brain} onAdded={onAdded} />}
    {list?.error
      ? <p className="mcp-none" role="alert">{list.error}</p>
      : list && (hits.length === 0
        ? <p className="mcp-none">没有</p>
        : <ul className="set-card set-rows prov-reg" aria-label="ACP 登记处">
          {hits.map(a => <RegistryRow key={a.id} brain={brain} agent={a} onAdded={onAdded} />)}
        </ul>)}
  </>;
}

function RegistryRow({ brain, agent: a, onAdded }: { brain: Brain; agent: RegistryAgent; onAdded: (r: Added) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setBusy(true); setError(null);
    const r = await brain.addRegistry(a.id);
    setBusy(false);
    if ('error' in r) setError(r.error); else onAdded(r);
  };
  return <li className="cat" data-registry={a.id} data-state={a.state}>
    <div className="cat-row">
      <ProviderIcon icon={a.icon} name={a.name} />
      <span className="cat-text">
        <span className="cat-name">{a.name}<span className="prov-version">{a.version}</span></span>
        <span className="cat-blurb">{a.description}</span>
      </span>
      {a.link && <a className="icon-btn" href={a.link} target="_blank" rel="noopener noreferrer" aria-label={`${a.name} 的网站`} title="网站"><Icon name="external" /></a>}
      {a.state === 'added' ? <span className="cat-on"><Icon name="check" />已添加</span>
        : a.state === 'missing' ? <span className="prov-missing">未安装</span>
        : <>
          {a.via && <span className="prov-via">{a.via}</span>}
          <button type="button" className="btn btn-soft cat-btn" aria-label={`添加 ${a.name}`} disabled={busy} onClick={() => void add()}>
            {busy && <i className="pulse-ring" aria-hidden="true" />}{busy ? '在装' : '添加'}
          </button>
        </>}
    </div>
    <Why text={error} />
  </li>;
}

/** 登记处里没有的：一个名字、一条命令。 */
function LocalAgent({ brain, onAdded }: { brain: Brain; onAdded: (r: Added) => void }) {
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(null);
    const r = await brain.addAgent({ label: label.trim(), command: command.trim() });
    setBusy(false);
    if ('error' in r) setError(r.error); else onAdded(r);
  };
  return <form className="set-card form prov-local" aria-label="本机 ACP 命令" onSubmit={e => void submit(e)}>
    <div className="form-field">
      <label className="form-label" htmlFor={`${ids}label`}>名字</label>
      <span className="field-box"><input id={`${ids}label`} autoComplete="off" maxLength={64} required value={label} onChange={e => { setLabel(e.target.value); setError(null); }} /></span>
    </div>
    <div className="form-field">
      <label className="form-label" htmlFor={`${ids}cmd`}>命令</label>
      <span className="field-box"><input id={`${ids}cmd`} className="mono" autoComplete="off" spellCheck={false} required placeholder="opencode acp" value={command} onChange={e => { setCommand(e.target.value); setError(null); }} /></span>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? '添加中' : '添加'}</button>
    </div>
  </form>;
}
