// 设置 → 连接器：最上面一格能搜、能贴链接；加上了的一行一个，点进去管它；下面是目录，点一下就连（多半会打开登录页），要先填东西的那几家进自己那一页。
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { McpFound, McpSearchResponse, McpServerView } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { getJson } from '../get-json.ts';
import { accountOf, together } from '../accounts.ts';
import { Icon } from '../icon.tsx';
import { LoginButton, customPage, lineOf, useFix } from './connector-parts.tsx';
import { Logo } from './logo.tsx';
import { Entry, Group } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { MCP_API, useConnectors, type Connectors, type Service } from './use-connectors.ts';

// 停手这么久才去登记处搜。
const SEARCH_AFTER_MS = 450;
const POPULAR = '常用';
/** 看着就是要拿去连的：链接、JSON、一行命令，或文档里那句 mcp add。认不认得出由 core 定，这里只管要不要给「连接」这一行。 */
const isSpec = (text: string) => /^\s*(https?:\/\/|\{)|\bmcp add|^\s*(npx|uvx|bunx|docker|node|python3?|deno)\s/.test(text);
const hostOf = (text: string) => URL.canParse(text.trim()) ? new URL(text.trim()).host : null;

// 要处理的排最前，停用的排最后。
const RANK: Record<McpServerView['state'], number> = { auth: 0, failed: 0, connecting: 1, on: 1, off: 2 };

export function ConnectorsSection({ ctx, nav }: { ctx: SettingsContext; nav: SettingsNav }) {
  const c = useConnectors(ctx);
  if (!c.ready) return c.failed ? <p className="set-empty" role="alert">读取失败</p> : null;
  return <Directory ctx={ctx} c={c} nav={nav} />;
}

function Directory({ ctx, c, nav }: { ctx: SettingsContext; c: Connectors; nav: SettingsNav }) {
  // 打开这一页时就加上了的，上面那一组里有了，目录里不再列；刚点上的留在原处打勾。
  const [had] = useState(() => new Set([...c.servers.map(s => s.name), ...c.services.filter(s => s.state === 'connected').map(s => s.id)]));
  // 上面那一组打开时排好就不动了：点「重试」的那一行不从手底下跑掉。
  const ranks = useRef<Record<string, number>>({});
  const rank = (s: McpServerView) => ranks.current[s.name] ??= RANK[s.state];
  const [query, setQuery] = useState('');
  // 贴进来的原文：输入框只有一行，换行会丢。
  const [pasted, setPasted] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  // 连上一家，上面那一组就长一行：滚动补上同样的高度，手底下的卡不挪位。
  const chips = useRef<HTMLDivElement>(null);
  const top = useRef<number | null>(null);
  useLayoutEffect(() => {
    const was = top.current, now = chips.current?.offsetTop ?? null;
    if (was !== null && now !== null) chips.current?.closest('.sheet-body')?.scrollBy(0, now - was);
    top.current = now;
  }, [c.servers.length]);

  const q = query.trim().toLowerCase();
  const spec = pasted ?? (isSpec(query) ? query : null);
  const host = spec && hostOf(spec);
  const hit = (...fields: (string | undefined)[]) => fields.some(f => f?.toLowerCase().includes(q));
  const found = (s: Service) => spec ? s.host !== undefined && s.host === host : hit(s.name, s.blurb, s.category, s.id, s.keywords);
  const servers = together(c.servers).filter(s => q === '' || (!spec && hit(s.label, s.name, s.via, s.account))).toSorted((a, b) => rank(a) - rank(b));
  const engines = c.services.filter(s => s.engine && s.state === 'connected' && (q === '' || found(s)));
  const above = (s: Service) => had.has(s.id) && (s.state === 'connected' || c.servers.some(v => v.name === s.id));
  const services = c.services.filter(s => (q === '' || found(s)) && (spec !== null || !above(s)));
  // 目录里就有、又不用先填东西的那一家，点它就够了，不用再给一行自定义。
  const custom = spec !== null && !services.some(s => !s.form);
  const categories = [...new Set(c.services.map(s => s.category))];
  const sections: [string | null, Service[]][] = q !== '' ? [[null, services]]
    : category !== null ? [[null, services.filter(s => s.category === category)]]
    : [[POPULAR, services.filter(s => s.popular)], ...categories.map((name): [string, Service[]] => [name, services.filter(s => s.category === name && !s.popular)])];
  const card = (s: Service) => <ServiceCard key={s.id} service={s} c={c} nav={nav} />;
  const clear = () => { setQuery(''); setPasted(null); };

  return <div className="set-groups conn">
    <div className="conn-top">
      <label className="set-search">
        <Icon name="search" />
        <input type="search" aria-label="搜索连接器" placeholder="搜索，或粘贴链接" autoComplete="off" spellCheck={false} value={query}
          onChange={e => { setQuery(e.target.value); setPasted(null); }}
          onPaste={e => { const text = e.clipboardData.getData('text'); if (!query && isSpec(text)) { e.preventDefault(); setQuery(text.replace(/\s+/g, ' ').trim()); setPasted(text); } }}
          onKeyDown={e => { if (e.key === 'Escape' && query && !imeKey(e)) { e.preventDefault(); clear(); } }} />
      </label>
      <button type="button" className="btn btn-soft" onClick={() => nav.push(customPage())}><Icon name="plus" />自定义</button>
    </div>
    {custom && <ul className="conn-grid" data-wide=""><SpecCard text={spec} host={host} c={c} nav={nav} onTaken={clear} /></ul>}
    {servers.length + engines.length > 0 && <Group title="已添加">
      <ul className="set-rows">
        {servers.map(s => <ServerRow key={s.name} server={s} c={c} nav={nav} />)}
        {engines.map(s => <Entry key={s.id} data-server={s.id} data-state="on" logo={s.logo} name={s.name} line={s.blurb} onOpen={() => nav.push(s.id)} />)}
      </ul>
    </Group>}
    {q === '' && <div ref={chips} className="conn-chips" role="group" aria-label="分类">
      {[null, ...categories].map(name => <button key={name ?? ''} type="button" className="conn-chip" aria-pressed={category === name} onClick={() => setCategory(name)}>{name ?? '全部'}</button>)}
    </div>}
    {sections.filter(([, items]) => items.length > 0).map(([title, items]) => <section key={title ?? ''} className="set-group" aria-label={title ?? category ?? '搜索结果'}>
      {title && <div className="set-group-head"><h3 className="set-group-title">{title}</h3></div>}
      <ul className="conn-grid">{items.map(card)}</ul>
    </section>)}
    {q.length > 1 && !spec && <More ctx={ctx} q={query.trim()} c={c} nav={nav} empty={services.length + servers.length === 0} />}
  </div>;
}

/** 加上了的一行。要登录、连不上的，右边那颗按钮当场就能修。 */
function ServerRow({ server: s, c, nav }: { server: McpServerView; c: Connectors; nav: SettingsNav }) {
  const busy = c.busy(s.name);
  const line = lineOf(s, busy, c.why(s.name));
  const fix = useFix(s);
  const account = accountOf(s, c.servers);
  return <Entry data-server={s.name} data-state={s.state} logo={s.logo} name={s.label} aside={account} line={line.text} warn={line.warn} onOpen={() => nav.push(s.name)}
    action={fix && <LoginButton url={c.login(s.name)} busy={busy} label={[fix, s.label, account].filter(Boolean).join(' ')} onClick={() => void c.connect(s.name)}>{fix}</LoginButton>} />;
}

/** 目录里的一家。整张卡是一颗按钮：能直接连的当场连；要先填东西的推进它那一页，填错了、换一份、不等了都在那里；已经连着的推进去管。 */
function ServiceCard({ service: s, c, nav }: { service: Service; c: Connectors; nav: SettingsNav }) {
  const busy = c.busy(s.id);
  const waiting = busy ? null : s.state === 'pending' ? '等待登录' : s.state === 'file' ? '等待下载' : null;
  const why = c.why(s.id);
  const connected = s.state === 'connected';
  const paged = s.form !== undefined && !s.quick;
  // 一组几家的那张卡连上以后没有自己的页。
  const managed = connected && (s.engine === true || c.servers.some(v => v.name === s.id));
  const act = async () => {
    if (connected || paged) { nav.push(s.id); return; }
    // 本机的登录用不了，换成填的。
    if (await c.connect(s.id) !== null && s.form) nav.push(s.id);
  };
  return <Card id={s.id} state={busy ? 'busy' : s.state} logo={s.logo} name={s.name} url={paged ? undefined : c.login(s.id)} disabled={(busy && !paged) || (connected && !managed)}
    line={busy ? '连接中' : waiting ?? why ?? s.blurb} bad={!busy && waiting === null && why !== null} onClick={() => void act()} />;
}

function Card({ id, state, logo, name, line, bad, url, disabled, onClick }: {
  id: string; state: Service['state'] | 'busy'; logo?: string; name: string; line: string; bad?: boolean; url?: string; disabled?: boolean; onClick: () => void;
}) {
  const inside = <>
    <Logo src={logo} name={name} />
    <span className="conn-text">
      <span className="conn-name">{name}</span>
      <span className="conn-line" data-bad={bad ? '' : undefined} title={line}>{url ? '打开登录页' : line}</span>
    </span>
    <span className="conn-act">{state === 'busy' || state === 'file' || (state === 'pending' && !url) ? <i className="spin-ring" /> : <Icon name={url ? 'external' : state === 'connected' ? 'check' : 'plus'} />}</span>
  </>;
  const word = state === 'connected' ? '已连接' : state === 'auth' ? '重新登录' : '连接';
  return <li className="conn-cell" data-catalog={id} data-state={state}>
    {url ? <a className="conn-card" href={url} target="_blank" rel="noopener noreferrer">{inside}</a>
      : <button type="button" className="conn-card" aria-label={state === 'connected' ? `${name}，${word}` : `${word} ${name}`} aria-busy={state === 'busy' ? true : undefined} disabled={disabled} onClick={onClick}>{inside}</button>}
  </li>;
}

/** 贴进来的那一条：点了就连。对方要访问令牌、或几台里有没加上的，推进自定义那一页。onTaken：这条用掉了，搜索框该清空，不然回来像是没加上。 */
function SpecCard({ text, host, c, nav, onTaken }: { text: string; host: string | null; c: Connectors; nav: SettingsNav; onTaken: () => void }) {
  // 带上原文：换贴一条，上一条的报错不算它的。
  const key = `+spec ${text}`;
  const add = async () => {
    const r = await c.add(key, { text });
    if ('error' in r) { if (r.token) { onTaken(); nav.push(customPage({ text, token: true })); } return; }
    onTaken();
    if (r.failed.length > 0) nav.push(customPage({ failed: r.failed }));
    else if (r.added.length === 1 && r.added[0] !== undefined) nav.push(r.added[0]);
  };
  const why = c.why(key);
  return <Card id="+spec" state={c.busy(key) ? 'busy' : 'available'} name={host ?? text.replace(/\s+/g, ' ').trim()} line={c.busy(key) ? '连接中' : why ?? '自定义连接器'} bad={why !== null} disabled={c.busy(key)} onClick={() => void add()} />;
}

/** 目录以外的，去 MCP 官方登记处搜。 */
function More({ ctx, q, c, nav, empty }: { ctx: SettingsContext; q: string; c: Connectors; nav: SettingsNav; empty: boolean }) {
  const [got, setGot] = useState<{ q: string; results: McpFound[]; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => void getJson<McpSearchResponse>(ctx.read, `${MCP_API}/search?q=${encodeURIComponent(q)}`).then(found => {
      if (live) setGot(found.ok ? { q, results: found.value.results } : { q, results: [], error: found.error });
    }), SEARCH_AFTER_MS);
    return () => { live = false; window.clearTimeout(timer); };
  }, [ctx.read, q]);
  if (got?.q !== q) return <p className="conn-note" role="status"><i className="spin-ring" aria-hidden="true" />正在搜索更多</p>;
  if (got.results.length === 0) return got.error || empty ? <p className="conn-note" role="status">{got.error ?? '没有找到'}</p> : null;
  const add = async (f: McpFound) => {
    const r = await c.add(f.url, { text: f.url, name: f.name });
    if ('error' in r && r.token) nav.push(customPage({ text: f.url, name: f.name, token: true }));
  };
  return <section className="set-group" aria-label="更多">
    <div className="set-group-head"><h3 className="set-group-title">更多</h3></div>
    <ul className="conn-grid">
      {got.results.map(f => {
        // core 不搜已经加上的主机，所以这里主机对上了，就是刚点上的那一条：卡还在原处，状态跟着那一台走。
        const server = c.servers.find(s => s.via === f.host);
        const at = server?.name ?? f.url;
        const busy = c.busy(at), why = server?.state === 'on' ? null : c.why(at);
        const state = busy ? 'busy' : server?.state === 'on' ? 'connected' : server?.pending ? 'pending' : 'available';
        return <Card key={f.url} id={f.url} state={state} name={f.name} url={c.login(at)} line={busy ? '连接中' : state === 'pending' ? '等待登录' : why ?? f.host} bad={!busy && state !== 'pending' && why !== null} disabled={busy}
          onClick={() => server ? nav.push(server.name) : void add(f)} />;
      })}
    </ul>
  </section>;
}
