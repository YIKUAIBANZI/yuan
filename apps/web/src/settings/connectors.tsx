// 设置 → 连接器：上面一个搜索框和两个页签。「可用」最上面是搜索，下面是 core 给的目录，一家一行，点一下开授权页、就地填几格再连，或直接连；「已连接」一个服务一张卡，开关当场连、断，点开后每个工具是一枚小签，在「直接用」「先问我」两栏之间点一下或拖过去。最下面贴一段配置就连。
import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { McpAuthorizeResponse, McpCatalogItem, McpResponse, McpServerView, McpToolChip, McpToolMode, SearchProvider, SearchResponse, SettingsError } from '@yuan/shared';
import { useCopied } from '../copied.ts';
import { Icon } from '../icon.tsx';
import { KeyForm } from '../key-form.tsx';
import { Segmented } from '../segmented.tsx';
import { Confirm, Group, Switch, Why } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { UNCONFIRMED, useFlash, useSettings, type Send } from './use-settings.ts';

const API = '/api/settings/mcp';
const SEARCH = '/api/settings/search';
const of = (server: string) => `${API}/${encodeURIComponent(server)}`;
type Tab = 'available' | 'connected';
const TABS = [['available', '可用'], ['connected', '已连接']] as const;
/** 开授权页，回 core 那句没连上的话；连上了回 null。values：自备客户端的那几格，走 join。 */
type Authorize = (id: string, values?: Record<string, string>) => Promise<string | null>;

export function ConnectorsSection({ ctx }: { ctx: SettingsContext }) {
  const { data, failed, set, send } = useSettings<McpResponse>(ctx.read, API, ctx.stamp);
  const search = useSettings<SearchResponse>(ctx.read, SEARCH, ctx.stamp);
  const [tab, setTab] = useState<Tab | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [joining, setJoining] = useState(false);
  const [why, flash] = useFlash(6000);
  const authorize = authorizer(ctx.read, set);
  const add = async (value: string) => {
    if (!value.trim() || joining) return;
    setJoining(true);
    const failed = await send(API, 'POST', { text: value });
    setJoining(false); flash(failed);
    if (failed === null) { setText(''); setTab('connected'); }
  };
  // 搜索排在最上面，晚到会把整页往下推：两样都到了再画。
  if (!data || (!search.data && !search.failed)) return failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  // 头一回拿到数据定落在哪页；之后主人点哪页是哪页，连上一家也不跳走。
  if (tab === null) setTab(data.servers.length > 0 ? 'connected' : 'available');
  const page = tab ?? 'available';
  const q = query.trim().toLowerCase();
  const hit = (...fields: string[]) => !q || fields.some(f => f.toLowerCase().includes(q));
  const engines = (search.data?.providers ?? []).filter(p => hit(p.name, p.blurb, p.category));
  const catalog = data.catalog.filter(c => hit(c.name, c.blurb, c.category));
  const servers = data.servers.filter(s => hit(s.label ?? s.name, s.via));
  const trouble = data.servers.some(s => s.state === 'auth' || s.state === 'failed');
  const none = q !== '' && (page === 'available' ? engines.length + catalog.length === 0 : data.servers.length > 0 && servers.length === 0);
  return <div className="set-groups">
    <div className="mcp-head">
      <label className="mcp-search">
        <Icon name="search" />
        <input type="search" aria-label="搜索连接器" placeholder="搜索" value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Escape' && query) { e.preventDefault(); setQuery(''); } }} />
      </label>
      <Segmented className="mcp-tabs" label="连接器" options={TABS} value={page} onChange={setTab} dots={trouble ? ['connected'] : []} />
    </div>
    <div key={page} className="set-groups mcp-page">
      {none
        ? <p className="mcp-none">没有找到</p>
        : page === 'available'
          ? <>
            <Catalog items={engines} row={p => <CatalogRow key={p.id} item={p}
              join={values => search.send(`${SEARCH}/${p.id}`, 'PUT', values)} remove={() => search.send(`${SEARCH}/${p.id}`, 'DELETE')} />} />
            <Catalog items={catalog} row={c => <McpRow key={c.id} item={c} authorize={authorize} send={send} />} />
          </>
          : servers.length > 0 && <ul className="mcp-list" aria-label="已连接">
            {servers.map(s => <Server key={s.name} server={s} modes={data.modes} open={open === s.name} send={send} flash={flash} authorize={authorize}
              onToggle={() => setOpen(open === s.name ? null : s.name)} />)}
          </ul>}
    </div>
    <section className="set-group mcp-add" aria-label="添加">
      <div className="set-card mcp-paste-card" data-busy={joining ? '' : undefined}>
        <span className="mcp-paste-mark">{joining ? <i className="pulse-ring" aria-hidden="true" /> : <Icon name="plus" />}</span>
        <textarea className="mcp-paste mono" rows={1} aria-label="添加连接器" placeholder={joining ? '连接中' : data.hint} value={joining ? '' : text} disabled={joining}
          onChange={e => setText(e.target.value)}
          // 贴进来就连，不用再点一下；手敲的按回车。
          onPaste={e => { const pasted = e.clipboardData.getData('text'); if (!text.trim() && pasted.trim()) { e.preventDefault(); setText(pasted); void add(pasted); } }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void add(text); } }} />
      </div>
      <Why text={why} />
    </section>
  </div>;
}

function authorizer(read: SettingsContext['read'], set: (next: McpResponse) => void): Authorize {
  return async (id, values) => {
    // 先同步开一个空标签，等 core 给了地址再跳；放到回调里开会被浏览器当弹窗拦掉。授权完 core 推 settings.changed，那一行自己变。
    const blank = window.open('', '_blank');
    const r = await read(`${of(id)}/${values ? 'join' : 'authorize'}`, { method: 'POST', body: JSON.stringify(values ? { values } : {}) }).catch(() => null);
    if (r === null) { blank?.close(); return UNCONFIRMED; }
    const json = await r.json() as McpAuthorizeResponse | SettingsError;
    if (!r.ok) { blank?.close(); return (json as SettingsError).error; }
    const { url, ...next } = json as McpAuthorizeResponse;
    set(next);
    if (!url) { blank?.close(); return null; }
    // Mac 壳不给空标签（blank 是 null），拿到地址再开，壳把它交给默认浏览器。
    if (!blank) { window.open(url, '_blank', 'noopener'); return null; }
    blank.opener = null;
    blank.location.href = url;
    return null;
  };
}

/** 别处点「连接」推进来的一页：目录里那一家，和目录里那一行一样连。page 是目录里的 id。 */
export function ConnectorPage({ ctx, page, nav }: { ctx: SettingsContext; page: string; nav: SettingsNav }) {
  const { data, failed, set, send } = useSettings<McpResponse>(ctx.read, API, ctx.stamp);
  const item = data?.catalog.find(c => c.id === page);
  if (!item) return !data && failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  return <section className="thread" aria-label={item.name} data-connector-page={item.id}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={nav.back}><Icon name="back" /></button>
      <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">连接器</span></h2></div>
    </header>
    <div className="thread-body"><Group><ul className="set-rows"><McpRow item={item} authorize={authorizer(ctx.read, set)} send={send} /></ul></Group></div>
  </section>;
}

/** 目录按分类分组，组的先后是分类头一回出现的先后。 */
function Catalog<T extends McpCatalogItem>({ items, row }: { items: T[]; row: (item: T) => ReactNode }) {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(item.category, [...(groups.get(item.category) ?? []), item]);
  return <>{[...groups].map(([category, rows]) => <Group key={category} title={category}>
    <ul className="set-rows">{rows.map(row)}</ul>
  </Group>)}</>;
}

// 连上了 core 回的整页换上，这一行自己变「已连接」。带 callback 的还要开授权页：authorize 得在点击里同步调到，前面不能先 await。
function McpRow({ item, authorize, send }: { item: McpCatalogItem; authorize: Authorize; send: Send }) {
  return <CatalogRow item={item}
    join={values => values && item.callback === undefined ? send(`${of(item.id)}/join`, 'POST', { values }) : authorize(item.id, values)} />;
}

const VERB: Record<Exclude<McpCatalogItem['state'], 'connected'>, string> = { available: '连接', pending: '待授权', auth: '重新连接' };

/** 目录里的一行。join 去连，回没连上的那句话，连上了回 null；values 是填好的几格，不用填的那家没有。给了 remove 的，连上后就地能移除。 */
function CatalogRow({ item, join, remove }: {
  item: SearchProvider; join: (values?: Record<string, string>) => Promise<string | null>; remove?: () => Promise<string | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [filling, setFilling] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [copied, copy] = useCopied();
  const button = useRef<HTMLButtonElement>(null);
  const fields = item.fields;
  const run = async (go: () => Promise<string | null>) => {
    setBusy(true); setFailed(null);
    const why = await go();
    setFailed(why); setBusy(false);
    if (why === null) setFilling(false);
  };
  const close = () => { setFilling(false); button.current?.focus(); };
  const onClick = () => {
    if (!fields?.length) void run(() => join(fields && {}));
    else if (filling) close();
    else { setFilling(true); setFailed(null); }
  };
  const open = filling && fields !== undefined && fields.length > 0 && item.state !== 'connected';
  return <li className="cat" data-catalog={item.id} data-state={item.state}>
    <div className="cat-row">
      <span className="cat-mark">{item.icon ? <Glyph d={item.icon} /> : Array.from(item.name)[0]}</span>
      <span className="cat-text"><span className="cat-name">{item.name}</span><span className="cat-blurb">{item.blurb}</span></span>
      {item.state === 'connected'
        ? confirming && remove
          ? <Confirm ask={`移除 ${item.name}？`} act="移除" label="确认移除" onYes={() => { setConfirming(false); void run(remove); }} onNo={() => setConfirming(false)} />
          : <>
            {remove && !item.fixed && <button type="button" className="link-btn" aria-label={`移除 ${item.name}`} disabled={busy} onClick={() => setConfirming(true)}>移除</button>}
            <span className="cat-on"><Icon name="check" />已连接</span>
          </>
        : !item.fixed && <button ref={button} type="button" className="btn btn-soft cat-btn" disabled={busy && !open} onClick={onClick}
          aria-expanded={fields?.length ? open : undefined} aria-label={`${open ? '取消' : item.state === 'auth' ? '重新连接' : '连接'} ${item.name}`}>
          {((busy && !open) || item.state === 'pending') && <i className="pulse-ring" aria-hidden="true" />}{open ? '取消' : VERB[item.state]}
        </button>}
    </div>
    {open && <KeyForm name={item.name} fields={fields} url={item.keyUrl} busy={busy} onSubmit={values => void run(() => join(values))} onClose={close}
      callback={item.callback === undefined ? undefined : <button type="button" className="cat-callback mono" aria-label="复制回调地址"
        onClick={() => copy(item.callback as string)}>
        {copied ? <Icon name="check" /> : <span>{item.callback}</span>}
      </button>} />}
    <Why text={failed ?? item.why ?? null} />
  </li>;
}

/** 目录给的单色标：24×24 的一条 path。 */
function Glyph({ d }: { d: string }) {
  return <svg className="mcp-glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={d} fill="currentColor" /></svg>;
}

function Server({ server: s, modes, open, send, flash, authorize, onToggle }: {
  server: McpServerView; modes: McpResponse['modes']; open: boolean; send: Send; flash: (why: string | null) => void; authorize: Authorize; onToggle: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const act = async (run: Promise<string | null>) => { setBusy(true); flash(await run); setBusy(false); };
  const on = s.state === 'on';
  const title = s.label ?? s.name;
  return <li className="set-card mcp" data-server={s.name} data-state={s.state} data-open={open ? '' : undefined} data-busy={busy ? '' : undefined}>
    <div className="mcp-row">
      <button type="button" className="mcp-main" aria-expanded={open} onClick={onToggle}>
        <i className="set-dot" data-tone={on ? 'ok' : s.state === 'failed' || s.state === 'auth' ? 'warn' : undefined} aria-hidden="true" />
        {s.icon && <Glyph d={s.icon} />}
        <span className={s.label ? 'mcp-name' : 'mcp-name mono'}>{title}</span>
        {s.state === 'failed' ? <span className="mcp-why">{busy ? '连接中' : s.why}</span>
          : s.state === 'auth' ? <span className="mcp-why">{busy ? '连接中' : '需需要重新连接'}</span>
          : <span className="mcp-via">{s.state === 'connecting' || (busy && !on) ? '连接中' : s.via}</span>}
        {s.tools.length > 0 && <span className="mcp-count">{s.tools.length}</span>}
        <span className="mcp-chev"><Icon name="chevron" /></span>
      </button>
      {s.state === 'auth'
        ? <button type="button" className="btn btn-soft cat-btn" aria-label={`重新连接 ${title}`} disabled={busy} onClick={() => void act(authorize(s.name))}>
          {busy && <i className="pulse-ring" aria-hidden="true" />}重新连接
        </button>
        : <Switch on={on} label={on ? `断开 ${s.name}` : `连接 ${s.name}`} disabled={busy || s.state === 'connecting'}
          onToggle={() => void act(send(`${of(s.name)}/${on ? 'disconnect' : 'connect'}`, 'POST'))} />}
    </div>
    {open && <div className="mcp-body">
      {s.tools.length > 0 && <Chips server={s.name} tools={s.tools} modes={modes} onMode={(tool, mode) => void send(`${of(s.name)}/tools/${encodeURIComponent(tool)}`, 'PUT', { mode }).then(flash)} />}
      <div className="mcp-foot">
        {confirming
          ? <Confirm ask={`移除 ${title}？`} act="移除" label="确认移除" onYes={() => void act(send(of(s.name), 'DELETE'))} onNo={() => setConfirming(false)} />
          : <button type="button" className="link-btn link-danger" onClick={() => setConfirming(true)}>移除</button>}
      </div>
    </div>}
  </li>;
}

/** 两栏小签。点一下换到另一栏；按住拖到另一栏松手也行；键盘左右键挪。锁着的不动。 */
function Chips({ server, tools, modes, onMode }: { server: string; tools: McpToolChip[]; modes: McpResponse['modes']; onMode: (tool: string, mode: McpToolMode) => void }) {
  const [drag, setDrag] = useState<{ name: string; dx: number; dy: number; over: McpToolMode | null } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const colAt = (x: number, y: number): McpToolMode | null =>
    ([...root.current?.querySelectorAll<HTMLElement>('[data-col]') ?? []].find(el => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; })?.dataset.col as McpToolMode | undefined) ?? null;
  const other = (tool: McpToolChip) => modes.find(m => m.id !== tool.mode)?.id;
  const start = (tool: McpToolChip) => (event: ReactPointerEvent) => {
    if (event.button !== 0 || tool.locked) return;
    const x = event.clientX; const y = event.clientY;
    let live: typeof drag = null;
    const move = (e: PointerEvent) => {
      if (live === null && Math.hypot(e.clientX - x, e.clientY - y) < 5) return;
      live = { name: tool.name, dx: e.clientX - x, dy: e.clientY - y, over: colAt(e.clientX, e.clientY) };
      setDrag(live);
    };
    const end = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end);
      setDrag(null);
      // 没挪就是点：换到另一栏。
      const to = live === null ? other(tool) : live.over;
      if (to && to !== tool.mode) onMode(tool.name, to);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end);
  };
  const onKeyDown = (tool: McpToolChip) => (event: KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    const next = event.key === 'Enter' || event.key === ' ' ? modes.find(m => m.id === other(tool)) : modes[modes.findIndex(m => m.id === tool.mode) + step];
    if ((step === 0 && event.key !== 'Enter' && event.key !== ' ') || tool.locked || !next || next.id === tool.mode) return;
    event.preventDefault();
    onMode(tool.name, next.id);
  };
  return <div ref={root} className="chip-cols" data-dragging={drag ? '' : undefined}>
    {modes.map(mode => <section key={mode.id} className="chip-col" data-col={mode.id} data-over={drag?.over === mode.id ? '' : undefined} aria-label={`${server}：${mode.label}`}>
      <h4 className="chip-col-title">{mode.label}<span>{tools.filter(t => t.mode === mode.id).length}</span></h4>
      <ul className="chips">
        {tools.filter(t => t.mode === mode.id).map(t => <li key={t.name} className="chip mono" data-tool={t.name} data-locked={t.locked ? '' : undefined} data-dragging={drag?.name === t.name ? '' : undefined}
          title={t.description} tabIndex={t.locked ? undefined : 0} role={t.locked ? undefined : 'button'} aria-keyshortcuts={t.locked ? undefined : 'ArrowLeft ArrowRight'}
          style={drag?.name === t.name ? { transform: `translate(${drag.dx}px, ${drag.dy}px)` } as CSSProperties : undefined}
          onPointerDown={start(t)} onKeyDown={onKeyDown(t)}>
          {t.locked && <Icon name="lock" />}{t.name}
        </li>)}
      </ul>
    </section>)}
  </div>;
}
