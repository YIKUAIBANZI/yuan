// 连接器推进来的几页：连着的一家（开关、哪些工具能直接用、断开）；要先填东西的一家；自己加一台。
import { useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import type { McpForm, McpResponse, McpServerView, McpToolMode, McpToolView } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { accountOf, siblings } from '../accounts.ts';
import { useCopied } from '../copied.ts';
import { Icon, type IconName } from '../icon.tsx';
import { KeyForm } from '../key-form.tsx';
import { Segmented } from '../segmented.tsx';
import { LoginButton, draftOf, lineOf, useFix, type Draft } from './connector-parts.tsx';
import { Disconnect, Fixbar, Hero, PageTitle, PushedPage, Steps, Swap } from './page-parts.tsx';
import { Entry, Group, Switch, Why } from './parts.tsx';
import type { SettingsContext, SettingsNav } from './sheet.tsx';
import { useConnectors, type Connectors, type Service } from './use-connectors.ts';
import { UNCONFIRMED, useFlash } from './use-settings.ts';

export function ConnectorPage({ ctx, page, nav }: { ctx: SettingsContext; page: string; nav: SettingsNav }) {
  const c = useConnectors(ctx);
  const draft = draftOf(page);
  const server = c.servers.find(s => s.name === page);
  const service = c.item(page);
  // 已经连着别的账号的那几家：这一页是再登录一个。
  const more = c.servers.some(s => s.another === page);
  // 从哪一家的页推过来的，退回去写那一家的名字。
  const from = c.servers.find(s => s.name === nav.under)?.label ?? '连接器';
  // 一组几家的那张卡写着还没连的是哪几家，登录时少勾了几项就不会全连上：开着这一页时变了，就是登录完了。
  const left = useRef(service?.blurb);
  left.current ??= service?.blurb;
  const joined = service?.blurb !== left.current;
  // 刚断开、或一组几家的刚连上：这一页没东西可看了，退回列表。
  const gone = c.ready && !draft && !server && (!service || joined || (service.state === 'connected' && !service.engine));
  const back = useRef(nav.back);
  back.current = nav.back;
  useEffect(() => { if (gone) back.current(); }, [gone]);
  return <PushedPage from={from} label={draft ? '自定义连接器' : server?.label ?? service?.name} onBack={nav.back} data-connector-page={draft ? 'custom' : page}>
    {!c.ready ? c.failed && <p className="set-empty" role="alert">读取失败</p>
      : draft ? <Custom draft={draft} c={c} nav={nav} />
      : server ? <Manage key={server.name} server={server} service={service} c={c} nav={nav} />
      : service?.engine && service.state === 'connected' ? <Engine service={service} c={c} nav={nav} />
      : service && !gone && <Join service={service} more={more} c={c} />}
  </PushedPage>;
}

/* ---------- 连着的一家 ---------- */

function Manage({ server: s, service, c, nav }: { server: McpServerView; service: Service | undefined; c: Connectors; nav: SettingsNav }) {
  const [lost, flash] = useFlash();
  const busy = c.busy(s.name), why = c.why(s.name);
  const line = lineOf(s, busy, why);
  // 点下去那一刻就是开的；连到一半也能关，关了这次就不连了。
  const on = s.state !== 'off' || busy;
  const fix = useFix(s);
  const account = accountOf(s, c.servers);
  // 填 key 连上的那几家能换一把；走网页登录的没有这一项。
  const swap = service?.form && !service.form.callback && !service.form.file ? service.form : null;
  return <>
    <Hero logo={s.logo} name={s.label} line={busy && !fix ? '连接中' : account ?? s.blurb ?? s.via}>
      {!fix && <Switch on={on} label={`启用 ${s.label}`} onToggle={() => void (on ? c.pause(s.name) : c.connect(s.name)).then(text => { if (text === UNCONFIRMED) flash(text); })} />}
    </Hero>
    {fix && <Fixbar text={line.text} warn={line.warn}>
      <LoginButton primary url={c.login(s.name)} busy={busy} onClick={() => void c.connect(s.name)}>{s.pending ? '重新打开登录页' : fix}</LoginButton>
    </Fixbar>}
    {/* 没连上的原因在上面那一条里，换密钥没换上的在那一格下面；剩下的才写在这。 */}
    <Why text={lost ?? (fix || swap || busy ? null : why)} />
    <Accounts server={s} c={c} nav={nav} />
    {s.state === 'on' && s.tools.length === 0 && <p className="conn-note">没有可用的工具</p>}
    {s.tools.length > 0 && <Tools tools={s.tools} modes={c.modes} dim={!on} onMode={(names, mode) => void c.setMode(s.name, names, mode).then(flash)}>
      {s.denied && <><span className="conn-denied">{s.pending ? '等待登录' : `${s.denied} 个未授权`}</span>
        <LoginButton url={c.login(s.name)} busy={busy} onClick={() => void c.connect(s.name)}>{s.pending ? '重新打开登录页' : '重新授权'}</LoginButton></>}
    </Tools>}
    {swap && <Swap name={s.label} fields={swap.fields} link={swap.link} busy={busy} onSubmit={values => c.connect(s.name, values)} />}
    <Remove id={s.name} name={account ? `${s.label}（${account}）` : s.label} c={c} nav={nav} onFail={flash} />
  </>;
}

/** 同一家的别的账号，点一个换过去看；最后一行再登录一个。 */
function Accounts({ server: s, c, nav }: { server: McpServerView; c: Connectors; nav: SettingsNav }) {
  const others = siblings(s, c.servers);
  const slot = s.another === undefined ? undefined : c.item(s.another);
  if (others.length === 0 && !slot) return null;
  return <Group className="accounts" label="账号" title={others.length > 0 ? '其他账号' : undefined}>
    {others.length > 0 && <ul className="set-rows">{others.map(v => {
      const line = lineOf(v, c.busy(v.name), c.why(v.name));
      return <Entry key={v.name} data-account={v.name} data-state={v.state} name={accountOf(v, c.servers) ?? v.label} line={line.text} warn={line.warn} onOpen={() => nav.swap(v.name)} />;
    })}</ul>}
    {slot && <AddAccount slot={slot} c={c} nav={nav} />}
  </Group>;
}

/** 手上有客户端的点一下就去登录；没有的，或上次没登录成（多半要换一份），推进它那一页一步步来。 */
function AddAccount({ slot, c, nav }: { slot: Service; c: Connectors; nav: SettingsNav }) {
  const { id, form } = slot;
  const busy = c.busy(id);
  const why = c.why(id);
  const login = () => void c.connect(id);
  const open = () => nav.push(id);
  const paged = form !== undefined && (!form.ready || why !== null);
  if (busy || slot.state === 'pending') return <div className="set-row" data-add-account="">
    <span className="set-add-mark"><i className="spin-ring" aria-hidden="true" /></span>
    <span className="set-row-label" role="status">{busy ? '连接中' : '等待登录'}</span>
    <button type="button" className="link-btn" onClick={() => void c.cancel(id)}>取消</button>
    {!busy && <LoginButton url={c.login(id)} busy={false} onClick={login}>重新打开登录页</LoginButton>}
  </div>;
  if (slot.state === 'file') return <button type="button" className="set-add" data-add-account="" onClick={open}><span className="set-add-mark"><i className="spin-ring" aria-hidden="true" /></span>等待下载</button>;
  return <>
    <button type="button" className="set-add" data-add-account="" onClick={paged ? open : login}><span className="set-add-mark"><Icon name="plus" /></span>添加账号</button>
    <Why text={why} />
  </>;
}

/** 网页搜索那两家：没有工具要管，只有换密钥和断开；写在配置文件里的两样都没有。 */
function Engine({ service: s, c, nav }: { service: Service; c: Connectors; nav: SettingsNav }) {
  const [lost, flash] = useFlash();
  return <>
    <Hero logo={s.logo} name={s.name} line={s.blurb} />
    <Why text={lost} />
    {s.fixed ? <p className="conn-note">由配置文件管理</p> : <>
      {s.form && <Swap name={s.name} fields={s.form.fields} link={s.form.link} busy={c.busy(s.id)} onSubmit={values => c.connect(s.id, values)} />}
      <Remove id={s.id} name={s.name} c={c} nav={nav} onFail={flash} />
    </>}
  </>;
}

/** 正在连的也能断开。 */
function Remove({ id, name, c, nav, onFail }: { id: string; name: string; c: Connectors; nav: SettingsNav; onFail: (why: string) => void }) {
  const [going, setGoing] = useState(false);
  const remove = async () => {
    setGoing(true);
    const failed = await c.remove(id);
    setGoing(false);
    if (failed === null) nav.back(); else onFail(failed);
  };
  return <Disconnect ask={`断开 ${name}？登录信息会一并删除`} busy={going} onYes={() => void remove()} />;
}

/* ---------- 工具：只读的一组，会改动的一组 ---------- */

const MODE_ICONS: Record<McpToolMode, IconName> = { direct: 'check', ask: 'hand', off: 'ban' };
// 工具不多就直接摊开。
const FEW = 8;

function Tools({ tools, modes, dim, onMode, children }: { tools: McpToolView[]; modes: McpResponse['modes']; dim: boolean; onMode: (names: string[], mode: McpToolMode) => void; children?: ReactNode }) {
  const groups = [['read', '只读', tools.filter(t => t.readOnly)], ['write', '写入和删除', tools.filter(t => !t.readOnly)]] as const;
  return <section className="set-group" aria-label="工具权限" data-dim={dim ? '' : undefined}>
    <div className="set-group-head"><h3 className="set-group-title">工具权限</h3>{children}</div>
    {groups.filter(([, , list]) => list.length > 0).map(([id, label, list]) => <ToolGroup key={id} id={id} label={label} tools={list} modes={modes} unfold={tools.length <= FEW} onMode={onMode} />)}
  </section>;
}

function ToolGroup({ id, label, tools, modes, unfold, onMode }: { id: string; label: string; tools: McpToolView[]; modes: McpResponse['modes']; unfold: boolean; onMode: (names: string[], mode: McpToolMode) => void }) {
  const [open, setOpen] = useState(unfold);
  // 「允许」对锁着的那几个就是「每次询问」。
  const at = (mode: McpToolMode) => tools.every(t => t.mode === (t.locked && mode === 'direct' ? 'ask' : mode));
  const options = (locked: boolean) => modes.filter(m => !(locked && m.id === 'direct')).map(m => [m.id, m.label] as const);
  return <div className="set-card tools" data-tools={id}>
    <div className="tools-head">
      <button type="button" className="tools-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="skill-chev"><Icon name="chevron" /></span>{label}<span className="tools-count">{tools.length}</span>
      </button>
      <Segmented<McpToolMode> label={label} options={options(tools.every(t => t.locked))} icons={MODE_ICONS} value={(['ask', 'off', 'direct'] as const).find(at) ?? null} onChange={mode => onMode(tools.map(t => t.name), mode)} />
    </div>
    {open && <ul className="tools-list">
      {tools.map(t => <li key={t.name} className="tool" data-tool={t.name} data-mode={t.mode}>
        <span className="tool-text"><span className="tool-name" title={t.name}>{t.title}</span>{t.description && <span className="tool-line" title={t.description}>{t.description}</span>}</span>
        {t.locked && <span className="tool-lock" title="对外发送需要你明确要求或确认，付款每次都要确认"><Icon name="lock" /></span>}
        <Segmented<McpToolMode> iconOnly label={t.title} options={options(t.locked === true)} icons={MODE_ICONS} value={t.mode} onChange={mode => onMode([t.name], mode)} />
      </li>)}
    </ul>}
  </div>;
}

/* ---------- 还没连的一家 ---------- */

/** more：这一家已经连着别的账号，这是再登录一个。 */
function Join({ service: s, more, c }: { service: Service; more: boolean; c: Connectors }) {
  const { form } = s;
  const busy = c.busy(s.id);
  const why = busy ? null : c.why(s.id);
  const join = (values?: Record<string, string>) => void c.connect(s.id, values);
  // 手上有客户端时一颗按钮就够；填错了、要换一份的，再摊开那几步。
  const [redo, setRedo] = useState(false);
  const back = form?.ready ? () => setRedo(false) : undefined;
  const hero = <Hero logo={s.logo} name={more ? `添加 ${s.name} 账号` : s.name} line={s.blurb} />;
  if (s.state === 'pending') return <>{hero}
    <Fixbar text={busy ? '连接中' : '等待登录'}><div className="set-fixbar-acts">
      <button type="button" className="btn btn-soft btn-pill" onClick={() => void c.cancel(s.id)}>取消</button>
      <LoginButton primary url={c.login(s.id)} busy={busy} onClick={() => join()}>重新打开登录页</LoginButton>
    </div></Fixbar>
  </>;
  if (form && (!form.ready || redo || s.state === 'file')) return <>{hero}{form.file
    ? <Fetch service={s} form={form} file={form.file} more={more} why={why} c={c} onBack={back} />
    : <><Fill form={form} name={s.name} busy={busy} onSubmit={join} onBack={back} /><Why text={why} />
      {back && <div className="conn-others"><button type="button" className="link-btn" onClick={back}>取消</button></div>}</>}</>;
  return <>{hero}
    <div className="set-go">
      <LoginButton primary url={undefined} busy={busy} onClick={() => join()}>{s.state === 'auth' || more ? '登录' : '连接'}</LoginButton>
      {form && !busy && <button type="button" className="link-btn" onClick={() => setRedo(true)}>{form.file ? '重新下载文件' : '重新填写'}</button>}
    </div>
    <Why text={why} />
  </>;
}

/** 先去拿、再填进来。 */
const Fill = ({ form, name, busy, onSubmit, onBack }: { form: McpForm; name: string; busy: boolean; onSubmit: (values: Record<string, string>) => void; onBack?: () => void }) =>
  <Steps link={form.link}>{[
    form.callback && <Callback key="callback" url={form.callback} />,
    <KeyForm key="fill" name={name} fields={form.fields} busy={busy} onSubmit={onSubmit} onClose={onBack} />,
  ]}</Steps>;

/** 去对方那一页下载一个文件就行：文件一到，core 读出来接着开登录页。没自动认出来的，拖进来或点着选；自己有客户端的，手动填。 */
function Fetch({ service: s, form, file, more, why, c, onBack }: { service: Service; form: McpForm; file: NonNullable<McpForm['file']>; more: boolean; why: string | null; c: Connectors; onBack?: () => void }) {
  const [other, setOther] = useState<'pick' | 'type' | null>(null);
  const busy = c.busy(s.id);
  const waiting = s.state === 'file';
  const going = waiting || busy;
  if (other === 'type') return <>
    <KeyForm name={s.name} fields={form.fields} busy={busy} onSubmit={values => void c.connect(s.id, values)} onClose={() => setOther(null)} />
    <Why text={why} />
    <div className="conn-others"><button type="button" className="link-btn" onClick={() => setOther(null)}>改为下载文件</button></div>
  </>;
  return <>
    <Steps>{[
      <div key="get" className="conn-fetch">
        <a className={`btn btn-pill ${going ? 'btn-soft' : 'btn-primary'}`} href={form.link?.url} target="_blank" rel="noopener noreferrer" onClick={() => void c.file(s.id)}>{form.link?.label}<Icon name="external" /></a>
        {more && <p className="conn-pick">在打开的页面里选择要添加的账号</p>}
        <p className="conn-hint">{file.hint}</p>
        {(going || other === 'pick') && <FileDrop label={file.label} waiting={waiting} busy={busy} onText={text => void c.file(s.id, text)} />}
        <Why text={why} />
      </div>,
      <p key="next" className="conn-next">{more ? '下载完成后自动打开登录页，选择同一个账号并同意' : '下载完成后自动打开登录页，同意即可'}</p>,
    ]}</Steps>
    <div className="conn-others">
      {!going && other === null && <button type="button" className="link-btn" onClick={() => setOther('pick')}>选择已下载的文件</button>}
      {!busy && <button type="button" className="link-btn" onClick={() => setOther('type')}>手动填写</button>}
      {going ? <button type="button" className="link-btn" onClick={() => void c.cancel(s.id)}>取消</button>
        : onBack && <button type="button" className="link-btn" onClick={onBack}>取消</button>}
    </div>
  </>;
}

function Callback({ url }: { url: string }) {
  const [copied, copy] = useCopied();
  return <div className="conn-callback">
    <span className="conn-callback-label">回调地址</span>
    <button type="button" className="cmd" aria-label="复制回调地址" title="复制" data-copied={copied ? '' : undefined} onClick={() => copy(url)}><code>{url}</code><span className="cmd-mark"><Icon name={copied ? 'check' : 'copy'} /></span></button>
  </div>;
}

/** 把文件拖进来，或点一下选；里面写了什么由 core 看。 */
function FileDrop({ label, waiting, busy, onText }: { label: string; waiting: boolean; busy: boolean; onText: (text: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const take = async (picked: File | undefined) => { if (picked) onText(await picked.text()); };
  // 拖给这一格的，不是发给元的附件：不让看板的拖放接走。
  const hold = (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); };
  return <>
    <button type="button" className="conn-drop" data-over={over ? '' : undefined} disabled={busy} onClick={() => input.current?.click()}
      onDragEnter={e => { hold(e); setOver(true); }} onDragOver={hold} onDragLeave={e => { e.stopPropagation(); setOver(false); }}
      onDrop={e => { hold(e); setOver(false); void take(e.dataTransfer.files[0]); }}>
      {busy || waiting ? <i className="spin-ring" aria-hidden="true" /> : <Icon name="drop" />}
      {busy ? '连接中' : waiting ? '等待下载' : `拖入 ${label}，或点按选择`}
      {waiting && !busy && <span className="conn-hint">没有自动读取时，拖入 {label}，或点按选择</span>}
    </button>
    <input ref={input} type="file" accept="application/json,.json" hidden aria-label={label} onChange={e => { void take(e.target.files?.[0]); e.target.value = ''; }} />
  </>;
}

/* ---------- 自己加 ---------- */

function Custom({ draft, c, nav }: { draft: Draft; c: Connectors; nav: SettingsNav }) {
  const key = '+custom';
  const [text, setText] = useState(draft.text ?? '');
  const [name, setName] = useState(draft.name ?? '');
  const [token, setToken] = useState('');
  const [wantsToken, setWantsToken] = useState(draft.token === true);
  // 一次贴了几台、其中没加上的：加上的已经在列表里，这里只说没加上的那几台。
  const [left, setLeft] = useState(draft.failed ?? []);
  const busy = c.busy(key);
  const submit = async () => {
    if (!text.trim() || busy) return;
    const r = await c.add(key, { text, ...(name.trim() && { name: name.trim() }), ...(token.trim() && { token: token.trim() }) });
    setLeft('error' in r ? [] : r.failed);
    if ('error' in r) { if (r.token) setWantsToken(true); return; }
    if (r.failed.length > 0) { setText(''); return; }
    // 只加了一台就去看它；一次加了几台回列表。
    nav.land(r.added.length === 1 && r.added[0] !== undefined ? r.added[0] : null);
  };
  return <form className="conn-custom" aria-label="自定义连接器" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <PageTitle>自定义连接器</PageTitle>
    <textarea className="field conn-spec mono" rows={4} autoFocus={!draft.token} aria-label="链接、命令或配置" placeholder={c.hint} spellCheck={false} value={text} disabled={busy} onChange={e => setText(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !imeKey(e)) { e.preventDefault(); void submit(); } }} />
    {wantsToken && <input className="field" type="password" autoFocus autoComplete="off" aria-label="访问令牌" placeholder="访问令牌" value={token} disabled={busy} onChange={e => setToken(e.target.value)} />}
    <input className="field" autoComplete="off" aria-label="名称" placeholder="名称（可选）" value={name} disabled={busy} onChange={e => setName(e.target.value)} />
    <Why text={left.length > 0 ? left.map(f => `${f.name}：${f.why}`).join('；') : c.why(key)} />
    <div className="conn-custom-foot"><button type="submit" className="btn btn-primary btn-pill" disabled={busy || !text.trim()}>{busy && <i className="spin-ring" aria-hidden="true" />}{busy ? '连接中' : '连接'}</button></div>
  </form>;
}
