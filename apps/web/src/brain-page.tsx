// 设置 → 模型 → 提供方里的某一家（自己加的 API 模型除外，它进表单）：没登录时先登录，型号，档位和连接方式这几样，怎么起的，断开。
// 每一样都是当场生效的设置；只有改命令要点「保存」。能选什么全来自 core 给的这一家的视图。
import { useEffect, useState } from 'react';
import type { BrainView } from '@yuan/shared';
import { imeKey } from './ime.ts';
import type { Brain } from './brain.tsx';
import { Cmd } from './cmd.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { ProviderModels } from './provider-models.tsx';
import { statusParts } from './providers.tsx';
import { RefreshClaude } from './refresh-claude.tsx';
import { Segmented } from './segmented.tsx';
import { Disconnect, Fixbar, Hero, PushedPage } from './settings/page-parts.tsx';
import { Fold, Group, Row, Switch, Why } from './settings/parts.tsx';

/** 换模型时档位尽量留着；新模型没这一档就回到它自己的默认（没报默认就不指定，agent 自己定）。 */
export function nextEffort(model: BrainView['models'][number], keep: string | null): string | null {
  return keep && model.efforts.includes(keep) ? keep : model.defaultEffort ?? null;
}

/** 思考档位那一行。 */
export function Effort({ efforts, value, onChange }: { efforts: string[]; value: string | null; onChange: (effort: string) => void }) {
  return <Row label="思考档位"><Segmented label="思考档位" options={efforts.map(e => [e, e] as const)} value={value} onChange={e => { if (e !== value) onChange(e); }} /></Row>;
}

export function BrainPage({ brain, view: b, onBack }: { brain: Brain; view: BrainView; onBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  // 用不了的原因写在下面那一条里，名字底下不重复。
  const status = b.unavailable ? [] : statusParts(b);
  const added = b.agent !== undefined || b.registry !== undefined;
  // core 不肯（比如它手上还有活）时留在这一页，把那句话摆出来。
  const run = async (act: () => Promise<string | null>, done?: () => void) => {
    setBusy(true); setError(null);
    const why = await act();
    setBusy(false); setError(why);
    if (why === null) done?.();
  };
  return <PushedPage from="模型" label={b.label} onBack={onBack} data-brain-page={b.id}>
    <Hero mark={<ProviderIcon icon={b.icon} name={b.label} />} name={b.label} line={status.map(p => p.text).join(' · ')} warn={status[0]?.tone === 'warn'}>
      {!b.unavailable && <Switch on={!b.off} label={`启用 ${b.label}`} disabled={busy} onToggle={() => void run(() => brain.enable(b.id, b.off === true))} />}
    </Hero>
    <Why text={error ?? brain.error} />
    {b.unavailable && <SignIn brain={brain} id={b.id} bad={b.unavailable} />}
    {b.registry?.latest && <Update brain={brain} id={b.registry.id} to={b.registry.latest} />}
    {(b.models.length > 0 || b.id === 'claude') && <ProviderModels brain={brain} view={b} action={b.id === 'claude' && !b.off && <RefreshClaude refresh={brain.refreshClaude} />} />}
    <Basics brain={brain} view={b} />
    {b.agent && <Command brain={brain} view={b} command={b.agent.command} />}
    <Facts brain={brain} view={b} />
    <Disconnect ask={`${added ? '移除' : '断开'} ${b.label}？`} act={added ? '移除' : '断开'} label={added ? '移除' : '断开连接'} busy={busy} onYes={() => void run(() => brain.disconnect(b.id), onBack)} />
  </PushedPage>;
}

/** 用不了的时候：一句原因，右边是登录和重新检测。只有一种登录方式就直接给按钮；几种都给就列出来，要在终端里做的给命令。 */
function SignIn({ brain, id, bad }: { brain: Brain; id: BrainView['id']; bad: NonNullable<BrainView['unavailable']> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const methods = bad.auth_methods ?? [];
  const only = methods.length === 1 && methods[0]?.type === 'agent' ? methods[0] : undefined;
  const login = async (method?: string) => {
    setBusy(method ?? 'login'); setError(null); setWaiting(false);
    const r = await brain.login(id, method);
    setBusy(null); setError(r.error ?? null); setWaiting(r.pending === true);
  };
  const recheck = async () => { setBusy('check'); setError(null); await brain.detect(); setBusy(null); setWaiting(false); };
  return <>
    <Fixbar warn={!waiting} text={waiting ? '请在浏览器中完成登录' : bad.reason}>
      <span className="set-fixbar-acts">
        <button type="button" className="btn btn-pill" disabled={busy !== null} onClick={() => void recheck()}>{busy === 'check' ? '检测中' : '重新检测'}</button>
        {(bad.login || only) && <button type="button" className="btn btn-primary btn-pill" disabled={busy !== null} onClick={() => void login(only?.id)}>{busy === (only?.id ?? 'login') ? '登录中' : '登录'}</button>}
      </span>
    </Fixbar>
    {bad.command && <Cmd text={bad.command} />}
    {methods.length > 0 && !only && <Group title="登录方式">
      <ul className="set-rows" aria-label="登录方式">
        {methods.map(m => <li key={m.id} data-auth-method={m.id} data-auth-type={m.type}>
          <Row label={m.name} line={m.description}>
            {m.type === 'agent' && <button type="button" className="btn btn-soft" disabled={busy !== null} onClick={() => void login(m.id)}>{busy === m.id && <i className="spin-ring" aria-hidden="true" />}{busy === m.id ? '登录中' : '登录'}</button>}
          </Row>
          {m.type === 'terminal' && m.command && <div className="prov-auth-cmd"><Cmd text={m.command} /></div>}
        </li>)}
      </ul>
    </Group>}
    <Why text={error} />
  </>;
}

/** 登记处出了新版：点了当场换上。 */
function Update({ brain, id, to }: { brain: Brain; id: string; to: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = async () => {
    setBusy(true); setError(null);
    const r = await brain.addRegistry(id);
    setBusy(false);
    if ('error' in r) setError(r.error);
  };
  return <>
    <Fixbar text={`新版本 ${to}`}><button type="button" className="btn btn-primary btn-pill prov-update" disabled={busy} onClick={() => void update()}>{busy && <i className="spin-ring" aria-hidden="true" />}{busy ? '更新中' : '更新'}</button></Fixbar>
    <Why text={error} />
  </>;
}

/** 档位、走哪条连接、显示名、登着的账号：有哪样画哪样。 */
function Basics({ brain, view: b }: { brain: Brain; view: BrainView }) {
  const model = b.models.find(m => m.id === b.pick?.model);
  const account = [b.account?.name, b.account?.plan].filter(Boolean).join(' · ');
  const tiered = model && model.efforts.length > 1;
  if (!tiered && !b.link && b.name === undefined && !account) return null;
  return <Group label="设置">
    {tiered && <Effort efforts={model.efforts} value={b.pick?.effort ?? null} onChange={effort => brain.pick(b.id, { model: model.id, effort })} />}
    {b.link && <Row label="连接方式"><Segmented label="连接方式" options={b.link.options.map(o => [o.id, o.label] as const)} value={b.link.mode} onChange={mode => brain.link(b.id, mode)} /></Row>}
    {b.name !== undefined && <DisplayName brain={brain} view={b} name={b.name} />}
    {account && <Row label="账号"><span className="set-row-value">{account}</span></Row>}
  </Group>;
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
  return <>
    <Row label="显示名" htmlFor={`label-${b.id}`}>
      <input id={`label-${b.id}`} className="field row-field" autoComplete="off" maxLength={64} placeholder={name} value={draft ?? b.label}
        onChange={e => { setDraft(e.target.value); setError(null); }} onBlur={() => void commit()}
        onKeyDown={e => {
          if (imeKey(e)) return;
          if (e.key === 'Enter') e.currentTarget.blur();
          // Esc 只还原这一格，不顺手退出这一页。
          if (e.key === 'Escape' && draft !== null) { e.preventDefault(); setDraft(null); }
        }} />
    </Row>
    <Why text={error} />
  </>;
}

/** 填命令加的那种，命令能改；core 试过起得来才换上。 */
function Command({ brain, view: b, command }: { brain: Brain; view: BrainView; command: string }) {
  const [draft, setDraft] = useState(command);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true); setError(null);
    setError(await brain.editAgent(b.id, { label: b.label, command: draft.trim() }));
    setBusy(false);
  };
  return <form className="set-group" onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
    <div className="set-group-head"><label className="set-group-title" htmlFor={`cmd-${b.id}`}>命令</label></div>
    <span className="field-box">
      <input id={`cmd-${b.id}`} className="mono" autoComplete="off" spellCheck={false} required value={draft} onChange={e => { setDraft(e.target.value); setError(null); }} />
      {draft.trim() !== command && <button type="submit" className="btn btn-soft prov-save" disabled={busy}>{busy ? '保存中' : '保存'}</button>}
    </span>
    <Why text={error} />
  </form>;
}

/** 平时用不着的：哪个版本、用哪个程序起的。 */
function Facts({ brain, view: b }: { brain: Brain; view: BrainView }) {
  const [open, setOpen] = useState(false);
  // 登记处的名单 core 有人问才拉：进这页问一次，有新版时「更新」才出得来。
  const { registry, refresh } = brain;
  const pinned = b.registry?.id;
  useEffect(() => { if (pinned) void registry().then(refresh); }, [pinned, registry, refresh]);
  // Codex 有元带的和本机装的两份：说清现在用的是哪份，另一份是什么版本。
  const bundled = b.codex?.source === 'bundled';
  const facts = [
    ['版本', [b.registry?.version ?? b.version, b.codex && (bundled ? '内置' : '本机')].filter(Boolean).join(' · ')],
    [bundled ? '本机版本' : '内置版本', b.codex && ((bundled ? b.codex.local : b.codex.bundled) ?? '未安装')],
    ['可执行文件', b.runtime?.command],
    ['启动参数', b.runtime?.args.join(' ')],
  ].filter(([, value]) => value);
  if (facts.length === 0) return null;
  return <div className="set-card">
    <Fold label="运行信息" open={open} onToggle={() => setOpen(!open)} />
    {open && <dl className="set-facts">{facts.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>}
  </div>;
}
