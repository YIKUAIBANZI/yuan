// 「读来的」那一页（TECH B31 初识），从记忆页最上面进：选来源 → 在读 → 一条条认、划、改。认了的进档案和偏好，这里就不再列。
import { useEffect, useState } from 'react';
import type { IntroItemView, IntroResponse, IntroSource } from '@yuan/shared';
import { getJson } from './get-json.ts';
import { Icon, type IconName } from './icon.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { InlineEdit, Switch } from './settings/parts.tsx';
import { UNCONFIRMED } from './settings/use-settings.ts';
import { command, type BoardRead } from './task-thread.tsx';

// core 的来源只给字不给图：两家编码工具借大脑那边的图标，其余用本地图标。
const GLYPHS: Partial<Record<IntroSource, IconName>> = { rules: 'file', notes: 'pencil', mail: 'mail' };

function SourceMark({ source, label }: { source: IntroSource; label: string }) {
  const glyph = GLYPHS[source];
  return glyph ? <span className="prov-icon" aria-hidden="true"><Icon name={glyph} /></span> : <ProviderIcon icon={`/api/brain/icons/${source}-acp`} name={label} />;
}

/** 今年的写几月几日，往年的写全。 */
function day(at: string, now = new Date()): string {
  const d = new Date(at);
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function put(read: BoardRead, path: string, body: unknown): Promise<void> {
  const response = await read(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const value = await response.json() as { error?: string; code?: string };
  if (!response.ok) throw new Error(value.error ?? value.code ?? `请求被拒绝（${response.status}）`);
}

/** 有没有东西可看：能读的来源、在读、等他认的。 */
export const hasIntro = ({ sources, run, items }: IntroResponse) => sources.length > 0 || items.length > 0 || run?.status === 'running';

export function IntroGroup({ read, stamp, onTask, onConnect }: { read: BoardRead; stamp: string; onTask: (ticket: string) => void; onConnect: (server: string) => void }) {
  const [data, setData] = useState<IntroResponse | null>(null);
  const [reloads, setReloads] = useState(0);
  // 已经有条目时点了「重读」：上面再摆出来源，条目照列。
  const [picking, setPicking] = useState(false);
  const [off, setOff] = useState<ReadonlySet<IntroSource>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void getJson<IntroResponse>(read, '/api/intro').then(got => { if (got.ok && live) setData(got.value); });
    return () => { live = false; };
  }, [read, stamp, reloads]);
  if (!data) return null;
  const { sources, run, items, groups } = data;
  const running = run?.status === 'running';
  if (!hasIntro(data)) return null;
  const setItems = (next: (list: IntroItemView[]) => IntroItemView[]) => setData(d => d && { ...d, items: next(d.items) });
  const chosen = sources.filter(s => s.connected !== false && !off.has(s.source)).map(s => s.source);
  const showPicker = !running && (picking || !items.length);

  const toggle = (source: IntroSource) => setOff(prev => { const next = new Set(prev); if (!next.delete(source)) next.add(source); return next; });
  const start = async () => {
    setBusy(true); setError('');
    const r = await read('/api/intro/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sources: chosen }) }).catch(() => null);
    // 409 是已经在读：重读一次就看到在读那一行。
    if (r === null) setError(UNCONFIRMED);
    else if (r.ok || r.status === 409) setPicking(false);
    else { const v = await r.json() as { error?: string; code?: string }; setError(v.error ?? v.code ?? `请求被拒绝（${r.status}）`); }
    setBusy(false); setReloads(n => n + 1);
  };
  // 认和划先拿掉，没成再按原位放回去。
  const judge = async (item: IntroItemView, verb: 'confirm' | 'strike') => {
    const at = items.findIndex(i => i.id === item.id);
    setError(''); setItems(list => list.filter(i => i.id !== item.id));
    try { await command(read, `/api/intro/items/${item.id}/${verb}`, {}); }
    catch (e) { setItems(list => [...list.slice(0, at), item, ...list.slice(at)]); setError((e as Error).message); }
  };
  const edit = async (item: IntroItemView, text: string) => {
    if (!text) return;
    setError(''); setItems(list => list.map(i => i.id === item.id ? { ...i, text } : i));
    try { await put(read, `/api/intro/items/${item.id}`, { text }); }
    catch (e) { setItems(list => list.map(i => i.id === item.id ? item : i)); setError((e as Error).message); }
  };
  const label = (source: IntroSource) => sources.find(s => s.source === source)?.label ?? source;

  return <section className="ws-group intro" aria-label="导入信息">
    {items.length > 0 && <p className="intro-bar"><span>{items.length} 条待确认</span>
      {!running && <button type="button" className="link-btn" onClick={() => setPicking(!picking)}>{picking ? '取消' : '重新读取'}</button>}</p>}
    {run && (running || run.status === 'failed') && <IntroRunning run={run} onTask={onTask} />}
    {showPicker && <div className="intro-pick">
      <ul className="ws-rows">{sources.map(s => <li key={s.source}>
        <div className="ws-row ws-row-two intro-src" data-intro-source={s.source}>
          <SourceMark source={s.source} label={s.label} />
          <span className="ws-row-lines"><span className="ws-row-title">{s.label}</span><span className="ws-row-sub">{s.detail}</span></span>
          {s.connected === false
            ? s.server && <button type="button" className="btn btn-soft" onClick={() => onConnect(s.server as string)}>连接</button>
            : <Switch on={!off.has(s.source)} label={s.label} onToggle={() => toggle(s.source)} />}
        </div>
      </li>)}</ul>
      {chosen.length > 0 && <button type="button" className="btn btn-primary intro-start" disabled={busy} onClick={() => void start()}>
        {busy && <i className="pulse-ring" aria-hidden="true" />}开始</button>}
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {groups.map(g => {
      const list = items.filter(i => i.kind === g.kind);
      return list.length > 0 && <div key={g.kind} className="intro-kind" role="group" aria-label={g.title}>
        <h3 className="intro-kind-title">{g.title}</h3>
        <ul className="intro-list">{list.map(item => <IntroRow key={item.id} item={item} label={label}
          onJudge={verb => void judge(item, verb)} onEdit={text => void edit(item, text)} />)}</ul>
      </div>;
    })}
  </section>;
}

/** 在读或没读完：一行，读了几份；有票就点进那张任务。停和续在任务页里。 */
function IntroRunning({ run, onTask }: { run: NonNullable<IntroResponse['run']>; onTask: (ticket: string) => void }) {
  const inner = <>
    {run.status === 'running' && <i className="pulse-ring" aria-hidden="true" />}
    <span className="ws-row-title">{run.status === 'running' ? '读取中' : '读取未完成'}</span>
    {run.parts.total > 0 && <span className="ws-row-meta">{run.parts.read} / {run.parts.total}</span>}
  </>;
  const ticket = run.ticket_id;
  return ticket
    ? <button type="button" className="ws-row intro-run" data-intro-run={run.id} onClick={() => onTask(ticket)}>{inner}</button>
    : <div className="ws-row intro-run" data-intro-run={run.id}>{inner}</div>;
}

/** 一条：字点上去就改；底下一行左边是最近那处出处（点开看原话），右边「不对」「对」。 */
function IntroRow({ item, label, onJudge, onEdit }: {
  item: IntroItemView; label: (source: IntroSource) => string;
  onJudge: (verb: 'confirm' | 'strike') => void; onEdit: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const latest = item.refs.reduce<IntroItemView['refs'][number] | null>((a, b) => !a || b.at > a.at ? b : a, null);
  return <li data-intro-item={item.id}>
    <div className="intro-row">
      {/* 改了没存上会回到原字：按字重挂，格子里的草稿跟着丢掉。 */}
      <InlineEdit key={item.text} multiline value={item.text} label={item.text} className="intro-text" onSave={onEdit} />
      <div className="intro-side">
          {latest && <button type="button" className="intro-ref" aria-expanded={open} aria-label={`${label(latest.source)} ${day(latest.at)}`} onClick={() => setOpen(!open)}>
            <SourceMark source={latest.source} label={label(latest.source)} /><time>{day(latest.at)}</time>
          </button>}
          <span className="intro-acts">
            <button type="button" className="link-btn" onClick={() => onJudge('strike')}>有误</button>
            <button type="button" className="link-btn intro-yes" onClick={() => onJudge('confirm')}>正确</button>
          </span>
      </div>
      {latest && <div className="fold" data-open={open ? '' : undefined} inert={!open}><div>
        <div className="mem-src">{item.refs.map((ref, n) => <div key={n} className="taste-ev">
          <p className="mem-quote">{ref.quote}</p>
          <p className="mem-foot intro-foot">
            <SourceMark source={ref.source} label={label(ref.source)} />
            <span className="intro-where">{ref.where}</span>
            <time>{day(ref.at)}</time>
          </p>
        </div>)}</div>
      </div></div>}
    </div>
  </li>;
}
