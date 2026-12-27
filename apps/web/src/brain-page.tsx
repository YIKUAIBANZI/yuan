// 设置 → 模型 → 提供方里的某一家（自己加的 API 模型除外，它进表单）：账号、显示名、怎么起的、走哪条连接、型号和档位、没登录时怎么登、断开。
// 每一样都是当场生效的设置；只有改命令要点「保存」。能选什么全来自 core 给的这一家的视图。
import { RefreshClaude } from './refresh-claude.tsx';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { BrainAuthMethod, BrainView } from '@yuan/shared';
import type { Brain } from './brain.tsx';
import { Cmd } from './channel-detail.tsx';
import { Icon } from './icon.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { ProviderModels } from './provider-models.tsx';
import { statusParts } from './providers.tsx';
import { Segmented } from './segmented.tsx';

/** 换模型时档位尽量留着；新模型没这一档就回到它自己的默认（没报默认就不指定，agent 自己定）。 */
export function nextEffort(model: BrainView['models'][number], keep: string | null): string | null {
  return keep && model.efforts.includes(keep) ? keep : model.defaultEffort ?? null;
}

function Rows({ label, children }: { label: string; children: ReactNode }) {
  return <div className="form-field"><span className="form-label">{label}</span><dl className="info prov-rows">{children}</dl></div>;
}
function Row({ name, mono, children }: { name: string; mono?: boolean; children: ReactNode }) {
  return <div className="info-row"><dt>{name}</dt><dd className={mono ? 'mono prov-mono' : undefined}>{children}</dd></div>;
}

export function BrainPage({ brain, view: b, onBack }: { brain: Brain; view: BrainView; onBack: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const model = b.models.find(m => m.id === b.pick?.model);
  const status = statusParts(b);
  const hasAuthAction = Boolean(b.unavailable?.auth_methods?.length || b.unavailable?.login || b.unavailable?.command);
  const recheck = async () => {
    setChecking(true); setError(null);
    try { await brain.detect(); } finally { setChecking(false); }
  };
  // core 不肯断（比如它手上还有活）时留在这一页，把那句话摆出来。
  const disconnect = async () => {
    setLeaving(true); setError(null);
    const why = await brain.disconnect(b.id);
    if (why === null) { onBack(); return; }
    setLeaving(false); setError(why);
  };
  return <section className="thread" aria-label={b.label} data-brain-page={b.id}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
      <ProviderIcon icon={b.icon} name={b.label} />
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">{b.label}</span>{b.version && <span className="prov-version">{b.version}</span>}</h2>
        <p className="thread-sub" data-tone={status[0]?.tone === 'warn' ? 'warn' : undefined} aria-label="连接状态">{status.map(p => p.text).join(' · ')}</p>
      </div>
    </header>
    <div className="thread-body form">
      {b.unavailable?.auth_methods?.length
        ? <AuthMethods brain={brain} id={b.id} methods={b.unavailable.auth_methods} />
        : <>
          {b.unavailable?.login && <button type="button" className="btn btn-primary btn-block" onClick={() => void brain.login(b.id)}>登录</button>}
          {b.unavailable?.command && <Cmd text={b.unavailable.command} />}
        </>}
      {b.unavailable && <button type="button" className={`btn ${hasAuthAction ? 'btn-soft' : 'btn-primary'} btn-block`} disabled={checking} onClick={() => void recheck()}>
        {checking ? '重新检测中…' : '重新检测'}
      </button>}
      {b.codex && <>
        <Rows label="Codex CLI">
          <Row name="当前使用">{b.codex.source === 'bundled' ? '内置' : '本机'} · {b.version ?? '无法核实'}</Row>
          <Row name="元内置版本">{b.codex.bundled ?? '未找到锁定版本'}</Row>
          <Row name="本机安装版本">{b.codex.local ?? '未找到'}</Row>
        </Rows>
        {b.codex.source === 'bundled' && <details className="prov-note">
          <summary>缺少型号？查看内置 Codex 更新方式</summary>
          <p>确认账号有权限后，如果当前版本不支持该型号，需要升级内置 Codex。更新桌面端或 Homebrew 不会改变元的内置版本。</p>
          <p>内置版随元更新。先在新版目录运行 <code>{b.codex.verify}</code> 验证型号，等任务结束再升级元。当前不支持热切换。</p>
        </details>}
      </>}
      {b.account && (b.account.name || b.account.plan) && <Rows label="账号">
        {b.account.name && <Row name="名字">{b.account.name}</Row>}
        {b.account.plan && <Row name="订阅">{b.account.plan}</Row>}
      </Rows>}
      {b.name !== undefined && <DisplayName brain={brain} view={b} name={b.name} />}
      {b.link && <div className="form-field">
        <span className="form-label">连接方式</span>
        <Segmented label="连接方式" options={b.link.options.map(o => [o.id, o.label] as const)} value={b.link.mode} onChange={mode => brain.link(b.id, mode)} />
      </div>}
      {b.id === 'claude' && !b.off && <div className="label-row"><RefreshClaude refresh={brain.refreshClaude} /></div>}
      {b.models.length > 0 && <ProviderModels brain={brain} view={b} note={b.id === 'codex' && b.account?.plan ? `目录按当前 ${b.account.plan} 订阅权限下发` : undefined} />}
      {model && model.efforts.length > 1 && <div className="form-field">
        <span className="form-label">思考档位</span>
        <Segmented label="思考档位" options={model.efforts.map(e => [e, e] as const)} value={b.pick?.effort ?? ''} onChange={effort => brain.pick(b.id, { model: model.id, effort })} />
      </div>}
      {(b.runtime || b.agent || b.registry) && <Run brain={brain} view={b} />}
      {(error ?? brain.error) && <p className="form-error" role="alert">{error ?? brain.error}</p>}
      <div className="form-actions">
        <button type="button" className="btn btn-danger form-remove" disabled={leaving} onClick={() => void disconnect()}>{b.agent || b.registry ? '移除' : '断开'}</button>
      </div>
    </div>
  </section>;
}

/** ACP 握手报出的登录方式：agent 型点一下由 core 调 authenticate；terminal 型给带绝对路径和参数的可复制命令。 */
function AuthMethods({ brain, id, methods }: { brain: Brain; id: BrainView['id']; methods: BrainAuthMethod[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const firstAgent = methods.find(m => m.type === 'agent')?.id;
  const run = async (methodId: string) => {
    setBusy(methodId); setError(null); setPending(null);
    const r = await brain.login(id, methodId);
    setBusy(null);
    if (r.error) setError(r.error);
    else if (r.pending) setPending(methodId);
  };
  if (methods.length === 1 && methods[0]?.type === 'agent') {
    const m = methods[0];
    return <div className="form-field prov-auth">
      <button type="button" className="btn btn-primary btn-block" disabled={busy !== null} onClick={() => void run(m.id)}>
        {busy === m.id ? '登录中…' : pending === m.id ? '等待完成登录…' : m.name}
      </button>
      {m.description && <p className="prov-auth-note">{m.description}</p>}
      {pending === m.id && <p className="prov-auth-note" role="status">已发起登录，请在弹出的浏览器中完成；完成后这里会自动更新。</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>;
  }
  return <div className="form-field prov-auth">
    <span className="form-label">登录方式</span>
    <ul className="set-card set-rows prov-auth-list" aria-label="登录方式">
      {methods.map(m => <li key={m.id} className="prov-auth-row" data-auth-method={m.id} data-auth-type={m.type}>
        <div className="prov-auth-main">
          <span className="prov-auth-text">
            <span className="prov-auth-name">{m.name}</span>
            {m.description && <span className="prov-auth-desc">{m.description}</span>}
          </span>
          {m.type === 'agent' && <button type="button" className={`btn ${m.id === firstAgent ? 'btn-primary' : 'btn-soft'} cat-btn`}
            disabled={busy !== null} onClick={() => void run(m.id)}>
            {busy === m.id && <i className="pulse-ring" aria-hidden="true" />}
            {busy === m.id ? '登录中' : pending === m.id ? '等待中' : '登录'}
          </button>}
        </div>
        {m.type === 'terminal' && m.command && <Cmd text={m.command} />}
      </li>)}
    </ul>
    {pending && <p className="prov-auth-note" role="status">已发起登录，请在弹出的浏览器中完成；完成后这里会自动更新。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

/** 显示名：回车或移开就存，Esc 还原；清空回到它本来的名字。 */
function DisplayName({ brain, view: b, name }: { brain: Brain; view: BrainView; name: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const commit = async () => {
    if (draft === null) return;
    const next = draft.trim();
    if (next === b.label || (next === '' && b.label === name)) { setDraft(null); return; }
    // 等 core 回来再放下草稿，框里不会先闪回旧名字。
    const why = await brain.rename(b.id, next);
    setDraft(null); setError(why);
  };
  return <div className="form-field">
    <label className="form-label" htmlFor={`label-${b.id}`}>显示名</label>
    <span className="field-box">
      <input id={`label-${b.id}`} autoComplete="off" maxLength={64} placeholder={name} value={draft ?? b.label}
        onChange={e => { setDraft(e.target.value); setError(null); }} onBlur={() => void commit()}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur();
          // Esc 只还原这一格，不顺手退出这一页。
          if (e.key === 'Escape' && draft !== null) { e.preventDefault(); setDraft(null); }
        }} />
    </span>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

/** 怎么起的：可执行文件和参数；填命令加的能改命令，登记处加的能更新到最新。 */
function Run({ brain, view: b }: { brain: Brain; view: BrainView }) {
  const [command, setCommand] = useState(b.agent?.command ?? '');
  const [busy, setBusy] = useState<'save' | 'update' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 登记处的名单 core 有人问才拉：进这页问一次，有新版时「更新到」才出得来。
  const { registry, refresh } = brain;
  const pinned = b.registry?.id;
  useEffect(() => { if (pinned) void registry().then(refresh); }, [pinned, registry, refresh]);
  const save = async () => {
    setBusy('save'); setError(null);
    setError(await brain.editAgent(b.id, { label: b.label, command: command.trim() }));
    setBusy(null);
  };
  const update = async (id: string) => {
    setBusy('update'); setError(null);
    const r = await brain.addRegistry(id);
    setBusy(null);
    if ('error' in r) setError(r.error);
  };
  return <>
    {b.agent && <form className="form-field" onSubmit={e => { e.preventDefault(); if (busy === null) void save(); }}>
      <label className="form-label" htmlFor={`cmd-${b.id}`}>命令</label>
      <span className="field-box">
        <input id={`cmd-${b.id}`} className="mono" autoComplete="off" spellCheck={false} required value={command} onChange={e => { setCommand(e.target.value); setError(null); }} />
        {command.trim() !== b.agent.command && <button type="submit" className="btn btn-soft prov-save" disabled={busy !== null}>{busy === 'save' ? '保存中' : '保存'}</button>}
      </span>
    </form>}
    {(b.runtime || b.registry) && <Rows label="运行">
      {b.runtime && <Row name="可执行文件" mono>{b.runtime.command}</Row>}
      {b.runtime && b.runtime.args.length > 0 && <Row name="启动参数" mono>{b.runtime.args.join(' ')}</Row>}
      {b.registry && <Row name="版本" mono>{b.registry.version}</Row>}
    </Rows>}
    {b.registry?.latest && <button type="button" className="btn btn-soft prov-update" disabled={busy !== null} onClick={() => { if (b.registry) void update(b.registry.id); }}>
      {busy === 'update' ? '更新中' : `更新到 ${b.registry.latest}`}
    </button>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}
