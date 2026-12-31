// 第一次用：在空着的主对话里带着走五步，怎么称呼 → 挑大脑 → 挑工人 → 划条线 → 派第一件活。一次只问一件，每步都能不答就往下；走哪几步、走到哪由 core 说了算。
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { AccessResponse, BrainId, BrainResponse, BrainView, OwnerResponse, UsageResponse, WelcomeStep } from '@yuan/shared';
import { imeKey } from './ime.ts';
import type { Brain } from './brain.tsx';
import { Cmd } from './cmd.tsx';
import { Icon } from './icon.tsx';
import { useMachine } from './machine.ts';
import { ModelForm } from './model-form.tsx';
import { ProviderIcon } from './provider-icon.tsx';
import { Segmented } from './segmented.tsx';
import { OWNER_LABEL } from './settings/owner.tsx';
import { Switch } from './settings/parts.tsx';
import { usdAxis } from './settings/usage-format.ts';
import { useSettings } from './settings/use-settings.ts';
import { Sheet } from './sheet.tsx';
import type { BoardRead } from './task-thread.tsx';
import type { WelcomeAt } from './use-welcome.ts';

export function Welcome({ at, brain, read, drafted, onSend }: {
  at: WelcomeAt; brain: Brain; read: BoardRead;
  /** 聊天输入框里已经有东西：字、文件、文件夹。 */
  drafted: boolean;
  onSend: (text: string) => void;
}) {
  const data = brain.data;
  if (at.step === 'name') return <AskName read={read} at={at} drafted={drafted} />;
  if (at.step === 'job') {
    return <Screen step="job" title="从第一个任务开始" skip={at.next}>
      <ul className="welcome-list">{at.jobs.map(job => <li key={job}>
        <button type="button" className="welcome-row" onClick={() => onSend(job)}><span className="welcome-name">{job}</span><Icon name="send" /></button>
      </li>)}</ul>
    </Screen>;
  }
  if (!data) {
    return <Screen step={at.step} title="" skip={at.next}>
      {brain.loadError
        ? <><p className="form-error" role="alert">{brain.loadError}</p><button type="button" className="btn btn-soft" onClick={brain.refresh}>重试</button></>
        : <p className="welcome-wait" role="status">正在检查已安装的 Agent</p>}
    </Screen>;
  }
  if (at.step === 'limits') return <DrawLine read={read} data={data} at={at} />;
  return at.step === 'brain' ? <PickBrain brain={brain} data={data} at={at} /> : <PickWorkers brain={brain} data={data} at={at} />;
}

function Screen({ step, title, skip, children }: { step: WelcomeStep; title: string; skip?: () => void; children: ReactNode }) {
  return <section key={step} className="welcome" aria-label="开始使用" data-step={step}>
    {title && <h2 className="welcome-title">{title}</h2>}
    {children}
    {skip && <button type="button" className="link-btn welcome-skip" onClick={skip}>跳过</button>}
  </section>;
}

function AskName({ read, at, drafted }: { read: BoardRead; at: WelcomeAt; drafted: boolean }) {
  const { data, send } = useSettings<OwnerResponse>(read, '/api/settings/owner', 0);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    const failed = draft === null ? null : await send('/api/settings/owner', 'PUT', { name: draft });
    if (failed === null) at.next(); else setError(failed);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !imeKey(e)) { e.preventDefault(); void go(); }
  };
  // 这张卡比聊天输入框晚到：主人已经在那边打字就不抢焦点。autoFocus 只在挂上那一刻算数，之后他清空了也不会再跳过来。
  return <Screen step="name" title={OWNER_LABEL}>
    <input className="field welcome-field" aria-label={OWNER_LABEL} autoComplete="off" maxLength={20} autoFocus={!drafted} value={draft ?? data?.name ?? ''}
      onChange={e => setDraft(e.target.value)} onKeyDown={onKeyDown} />
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="button" className="btn btn-primary" onClick={() => void go()}>继续</button>
  </Screen>;
}

/** 本机的几家里，这会儿真能用的。 */
const usable = (b: BrainView) => b.kind === 'cli' && !b.off && !b.unavailable;

function PickBrain({ brain, data, at }: { brain: Brain; data: BrainResponse; at: WelcomeAt }) {
  const [form, setForm] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = data.brains.filter(usable);
  // 有能用的时候，只多列点一下就能登的；一家能用的都没有，才把怎么装摆出来。
  const rest = data.brains.filter(b => b.kind === 'cli' && b.unavailable && (ready.length === 0 || b.unavailable.login));
  const run = async (key: string, go: () => Promise<string | null>, next?: () => void) => {
    setBusy(key); setError(null);
    const why = await go();
    setBusy(null);
    if (why === null) next?.(); else setError(why);
  };
  const choose = (id: BrainId) => { brain.setChain([id, ...data.chain.filter(x => x !== id)]); at.next(); };
  // 填完密钥的那一家就是他要的：存好、列表里多出它来，就让它当大脑往下走。
  const before = useRef(new Set<BrainId>());
  const added = form ? data.brains.find(b => !before.current.has(b.id))?.id : undefined;
  useEffect(() => { if (added) choose(added); }, [added]);
  // 新扫到的先连上；连上了还可能没登录，那就留在这一步，它会带着「登录」出现在上面。
  const join = (id: BrainId) => void run(id, () => brain.connect(id));
  const login = (id: BrainId) => void run(id, async () => (await brain.login(id)).error ?? null);
  // 一家能想事情的都没有，后面几步也做不成：跳过就是先不走了。
  const thinks = data.brains.some(b => data.chain.includes(b.id) && !b.off && !b.unavailable);
  return <Screen step="brain" title="选择元使用的模型" skip={thinks ? at.next : at.end}>
    <ul className="welcome-list">
      {ready.map(b => <li key={b.id}><button type="button" className="welcome-row" data-brain={b.id} disabled={busy !== null} onClick={() => choose(b.id)}>
        <ProviderIcon icon={b.icon} name={b.label} /><span className="welcome-name">{b.label}</span>
        <span className="welcome-note">{b.account?.plan ?? '已登录'}</span><Icon name="chevron" />
      </button></li>)}
      {data.found.filter(f => f.via).map(f => <li key={f.id}><button type="button" className="welcome-row" data-found={f.id} disabled={busy !== null} onClick={() => join(f.id)}>
        <ProviderIcon icon={f.icon} name={f.label} /><span className="welcome-name">{f.label}</span>
        <span className="welcome-note">{busy === f.id ? '连接中' : '连接'}</span><Icon name="chevron" />
      </button></li>)}
      <li><button type="button" className="welcome-row" onClick={() => { before.current = new Set(data.brains.map(b => b.id)); setForm(true); }}>
        <span className="prov-icon" aria-hidden="true"><Icon name="plus" /></span><span className="welcome-name">用 API 密钥</span><Icon name="chevron" />
      </button></li>
      {rest.map(b => <li key={b.id}><div className="welcome-row" data-brain={b.id}>
        <ProviderIcon icon={b.icon} name={b.label} /><span className="welcome-name">{b.label}</span>
        <span className="welcome-note">{b.unavailable?.reason}</span>
        {b.unavailable?.login && <button type="button" className="btn btn-soft" disabled={busy !== null} onClick={() => login(b.id)}>登录</button>}
      </div>{b.unavailable?.command && <Cmd text={b.unavailable.command} />}</li>)}
    </ul>
    {error && <p className="form-error" role="alert">{error}</p>}
    {ready.length === 0 && <div className="welcome-none">
      {rest.length === 0 && !data.found.some(f => f.via) && <span role="status">这台电脑上没有找到可直接使用的 Agent</span>}
      <button type="button" className="btn btn-soft" disabled={busy !== null} onClick={() => void run('detect', async () => { await brain.detect(); return null; })}>{busy === 'detect' ? '检测中' : '重新检测'}</button>
    </div>}
    <Sheet id="welcome-model" label="添加模型" open={form} onClose={() => setForm(false)} className="sheet-narrow">
      <ModelForm brain={brain} data={data} id={null} preset={data.presets[0]?.id} from="选择模型" onBack={() => setForm(false)} onSaved={() => undefined} />
    </Sheet>
  </Screen>;
}

function PickWorkers({ brain, data, at }: { brain: Brain; data: BrainResponse; at: WelcomeAt }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 当大脑的那家自己也干活，不用再问。
  const others = data.brains.filter(b => b.id !== data.chain[0] && b.kind === 'cli' && !b.unavailable);
  const found = data.found.filter(f => f.via);
  const none = others.length === 0 && found.length === 0;
  useEffect(() => { if (none) at.next(); }, [none]);
  if (none) return null;
  const flip = async (go: () => Promise<string | null>) => { setBusy(true); setError(await go()); setBusy(false); };
  const head = data.brains.find(b => b.id === data.chain[0]);
  return <Screen step="workers" title="选择执行任务的工人">
    <ul className="welcome-list">
      {head && <li><div className="welcome-row" data-worker={head.id}><ProviderIcon icon={head.icon} name={head.label} /><span className="welcome-name">{head.label}</span><Icon name="check" /></div></li>}
      {others.map(b => <li key={b.id}><div className="welcome-row" data-worker={b.id}><ProviderIcon icon={b.icon} name={b.label} /><span className="welcome-name">{b.label}</span>
        <Switch on={!b.off} label={b.label} disabled={busy} onToggle={() => void flip(() => brain.enable(b.id, b.off === true))} /></div></li>)}
      {found.map(f => <li key={f.id}><div className="welcome-row" data-worker={f.id}><ProviderIcon icon={f.icon} name={f.label} /><span className="welcome-name">{f.label}</span>
        <Switch on={false} label={f.label} disabled={busy} onToggle={() => void flip(() => brain.connect(f.id))} /></div></li>)}
    </ul>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="button" className="btn btn-primary" disabled={busy} onClick={at.next}>继续</button>
  </Screen>;
}

/** 沙盒和每月上限：和设置里是同两个开关，点了就生效。没有走 API 密钥的模型就不花这份钱，不问。 */
function DrawLine({ read, data, at }: { read: BoardRead; data: BrainResponse; at: WelcomeAt }) {
  const access = useSettings<AccessResponse>(read, '/api/settings/access', 0);
  const usage = useSettings<UsageResponse>(read, '/api/settings/usage', 0);
  const [error, setError] = useState<string | null>(null);
  const paid = data.brains.some(b => b.kind === 'api' && !b.off && !b.unavailable);
  const cap = usage.data?.limits.month.usd;
  const { can } = useMachine();
  // 关不进沙盒、又没有按量付费的模型：这一步没有可问的，直接去下一步。
  const nothing = !can.sandbox && !paid;
  useEffect(() => { if (nothing) at.next(); }, [nothing]);
  if (nothing) return null;
  return <Screen step="limits" title="设置边界">
    <ul className="welcome-list">
      {can.sandbox && access.data && <li><div className="welcome-row"><label className="welcome-name" htmlFor="welcome-sandbox">在沙盒中执行任务</label>
        <Switch id="welcome-sandbox" on={access.data.sandbox} onToggle={() => void access.send('/api/settings/access/sandbox', 'PUT', { on: !access.data?.sandbox }).then(setError)} /></div></li>}
      {paid && cap !== undefined && <li><div className="welcome-row"><span className="welcome-name">每月费用上限</span>
        <Segmented label="每月费用上限" options={at.month_caps.map(n => [String(n), n === null ? '不限' : usdAxis(n)] as const)} value={String(cap)}
          onChange={v => void usage.send('/api/settings/usage/limits', 'PUT', { month: v === 'null' ? null : Number(v) }).then(setError)} /></div></li>}
    </ul>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button type="button" className="btn btn-primary" onClick={at.next}>继续</button>
  </Screen>;
}
