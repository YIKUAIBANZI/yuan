// 设置 → 模型 → 添加提供方：本机扫到的点一下就连上；填密钥的点一下进它的表单；再下面从 ACP 登记处加，或者填一条本机 ACP 命令。加成了直接落到那家自己的页。
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import type { BrainId, BrainResponse, RegistryAgent, RegistryResponse } from '@yuan/shared';
import { imeKey } from './ime.ts';
import type { Added, Brain } from './brain.tsx';
import { Icon } from './icon.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { PageTitle, PushedPage } from './settings/page-parts.tsx';
import { Why } from './settings/parts.tsx';

/** onOpen 推下一页（API 的表单）；onLand 换掉整摞落到那家的页，null 是回模型页。 */
export function AddProviderPage({ brain, data, onBack, onOpen, onLand }: {
  brain: Brain; data: BrainResponse; onBack: () => void; onOpen: (page: string) => void; onLand: (page: BrainId | null) => void;
}) {
  const ready = data.found.filter(a => a.via);
  // 正在连的那一家，'all' 是全部。
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; why: string } | null>(null);
  const run = async (id: string, act: () => Promise<string | null>, land: BrainId | null) => {
    setBusy(id); setFailed(null);
    const why = await act();
    setBusy(null);
    if (why === null) onLand(land); else setFailed({ id, why });
  };
  const added = (r: Added) => { if ('error' in r) setFailed({ id: 'all', why: r.error }); else onLand(r.id); };
  return <PushedPage from="模型" label="添加提供方" onBack={onBack} data-model-page="add">
    <PageTitle>添加提供方</PageTitle>
    {ready.length > 0 && <section className="set-group" aria-label="本机已安装">
      <div className="set-group-head">
        <h3 className="set-group-title">本机已安装</h3>
        {ready.length > 1 && <button type="button" className="link-btn link-accent" disabled={busy !== null} onClick={() => void run('all', () => brain.connectAll(ready.map(a => a.id)), null)}>{busy === 'all' ? '连接中' : '全部连接'}</button>}
      </div>
      <ul className="conn-grid">
        {ready.map(a => <Tile key={a.id} id={a.id} found icon={a.icon} name={a.label} line={busy === a.id ? '连接中' : failed?.id === a.id ? failed.why : a.via} bad={failed?.id === a.id} busy={busy === a.id} disabled={busy !== null}
          onClick={() => void run(a.id, () => brain.connect(a.id), a.id)} />)}
      </ul>
      <Why text={failed?.id === 'all' ? failed.why : null} />
    </section>}
    <section className="set-group" aria-label="API 密钥">
      <div className="set-group-head"><h3 className="set-group-title">API 密钥</h3></div>
      <ul className="conn-grid">
        {data.presets.map(p => <Tile key={p.id} id={p.id} icon={p.icon} name={p.label} line={p.models.slice(0, 2).map(m => m.label).join('、')} disabled={busy !== null} onClick={() => onOpen(`new:${p.id}`)} />)}
        <Tile id="custom" name="自定义 API" disabled={busy !== null} onClick={() => onOpen('new')} />
      </ul>
    </section>
    <Registry brain={brain} onAdded={added} />
  </PushedPage>;
}

/** 一家一张卡，整张是一颗按钮。found：本机扫到的，点了当场连；别的点了进表单。 */
function Tile({ id, found, icon, name, line, bad, busy, disabled, onClick }: { id: string; found?: boolean; icon?: string; name: string; line?: string; bad?: boolean; busy?: boolean; disabled?: boolean; onClick: () => void }) {
  return <li className="conn-cell" data-tile={id} data-found={found ? id : undefined} data-state={busy ? 'busy' : 'available'}>
    <button type="button" className="conn-card" aria-label={`${found ? '连接' : '添加'} ${name}`} aria-busy={busy ? true : undefined} disabled={disabled} onClick={onClick}>
      {id === 'custom' ? <span className="prov-icon" aria-hidden="true"><Icon name="plus" /></span> : <ProviderIcon icon={icon} name={name} />}
      <span className="conn-text"><span className="conn-name">{name}</span>{line && <span className="conn-line" data-bad={bad ? '' : undefined} title={line}>{line}</span>}</span>
      <span className="conn-act">{busy ? <i className="spin-ring" /> : <Icon name={found ? 'plus' : 'chevron'} />}</span>
    </button>
  </li>;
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
  return <section className="set-group prov-registry" aria-label="更多 Agent">
    <div className="set-group-head"><h3 className="set-group-title">更多 Agent</h3></div>
    <div className="conn-top">
      <label className="set-search">
        <Icon name="search" />
        <input type="search" aria-label="搜索 Agent" placeholder="搜索" autoComplete="off" spellCheck={false} value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape' && query && !imeKey(e)) { e.preventDefault(); setQuery(''); } }} />
      </label>
      <button type="button" className="btn btn-soft" aria-expanded={local} onClick={() => setLocal(!local)}>本机 ACP 命令</button>
    </div>
    {local && <LocalAgent brain={brain} onAdded={onAdded} />}
    {list?.error
      ? <p className="set-none" role="alert">{list.error}</p>
      : list && (hits.length === 0
        ? <p className="set-none">没有找到</p>
        : <ul className="set-card set-rows prov-reg" aria-label="更多 Agent">
          {hits.map(a => <RegistryRow key={a.id} brain={brain} agent={a} onAdded={onAdded} />)}
        </ul>)}
  </section>;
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
            {busy && <i className="spin-ring" aria-hidden="true" />}{busy ? '安装中' : '添加'}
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
