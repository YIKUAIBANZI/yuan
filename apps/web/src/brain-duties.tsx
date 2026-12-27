// 设置 → 模型 → 分工里的三页：大脑（挑哪几家当大脑和先后，第一家打头；它当大脑时专门用的模型和档位）、意图（判断意图用的 Jev）、整理记忆用哪家。
// 次序、大脑的模型和整理记忆（含它用订阅 CLI 时的型号档位）点了当场生效；意图要 core 先试通才存，所以有保存钮。
import { RefreshClaude } from './refresh-claude.tsx';
import { useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { BrainPick, BrainResponse, BrainView, IntentInput } from '@yuan/shared';
import { pickableModels } from './bot-brain.ts';
import { BrainLine, enabledIds, useDragOrder } from './brain.tsx';
import type { Brain } from './brain.tsx';
import { nextEffort } from './brain-page.tsx';
import { Icon } from './icon.tsx';
import { KeyInput } from './model-form.tsx';
import { Segmented } from './segmented.tsx';

function Head({ title, sub, onBack }: { title: string; sub?: string; onBack: () => void }) {
  return <header className="thread-head">
    <button type="button" className="icon-btn" aria-label="返回" title="返回" onClick={onBack}><Icon name="back" /></button>
    <div className="thread-heading">
      <h2 className="thread-title"><span className="thread-title-text">{title}</span></h2>
      {sub && <p className="thread-sub">{sub}</p>}
    </div>
  </header>;
}

/** 先后次序：整行能拖（Alt+上下键也行）；点不是第一的那行就把它挪到第一，行尾移出。连着的其他几家点一下接到最后。
 *  下面是排第一那家当大脑时专门用的模型和档位。 */
export function BrainOrderPage({ brain, data, onBack }: { brain: Brain; data: BrainResponse; onBack: () => void }) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const chain = data.chain;
  const drag = useDragOrder(chain, brain.setChain);
  const head = data.brains.find(b => b.id === chain[0]);
  const rest = enabledIds(data).flatMap(id => chain.includes(id) ? [] : data.brains.filter(b => b.id === id));
  return <section className="thread" aria-label="大脑" data-model-page="brain-order">
    <Head title="大脑" onBack={onBack} />
    <div className="thread-body form">
      {brain.error && <p className="form-error" role="alert">{brain.error}</p>}
      {chain.length > 0 && <div className="form-field">
        <span className="form-label">先后次序</span>
        <ol className="info brain-order" role="radiogroup" aria-label="先后次序" data-dragging={drag.active ? '' : undefined}>
          {chain.map((id, i) => {
            const b = data.brains.find(x => x.id === id);
            return b && <li key={id} className="brain-row" role="none" data-brain={id} data-transport={b.connection?.transport} {...drag.row(id, i)}>
              <button type="button" className="brain-main" role="radio" aria-checked={i === 0} aria-label={b.label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                onClick={() => { if (i > 0) brain.setChain([id, ...chain.filter(x => x !== id)]); }}>
                <BrainLine view={b} index={i} pick={b.brain_pick ?? b.pick} /><span className="menu-check"><Icon name="check" /></span>
              </button>
              {chain.length > 1 && <button type="button" className="icon-btn set-remove" aria-label={`移出 ${b.label}`} title="移出"
                onClick={() => brain.setChain(chain.filter(x => x !== id))}><Icon name="close" /></button>}
            </li>;
          })}
        </ol>
      </div>}
      {rest.length > 0 && <div className="form-field">
        <span className="form-label">其他提供方</span>
        <ul className="info brain-list" aria-label="其他提供方">
          {rest.map(b => <li key={b.id} className="brain-row" data-brain={b.id}>
            <button type="button" className="brain-main" aria-label={`添加 ${b.label}`} onClick={() => brain.setChain([...chain, b.id])}>
              <BrainLine view={b} /><Icon name="plus" />
            </button>
          </li>)}
        </ul>
      </div>}
      {head && !head.unavailable && <BrainOwn brain={brain} view={head} />}
    </div>
  </section>;
}

/** 这家当大脑时专门用的：「默认」是跟这家自己页里挑的走；档位落在实际用的型号上，「默认」时也能换。停用的型号不列，挑了 core 也不收。 */
function BrainOwn({ brain, view: b }: { brain: Brain; view: BrainView }) {
  const own = b.brain_pick;
  const fallback = b.models.find(m => m.id === b.pick?.model);
  return <PickFields brain={brain} view={b} title={b.label} using={own ?? b.pick} checked={own?.model} onPick={p => brain.brainPick(b.id, p)}
    lead={<button type="button" className="menu-item" role="radio" aria-checked={!own} onClick={() => { if (own) brain.clearBrainPick(b.id); }}>
      <span className="menu-check"><Icon name="check" /></span>默认
      <span className="menu-aside">{[fallback?.label, b.pick?.effort].filter(Boolean).join(' · ')}</span>
    </button>} />;
}

/** 一家 CLI 的型号单选和思考档位；档位落在实际用的型号上。型号只有一个、档位也没得挑就什么都不画。
 * checked 是打勾的那个型号；lead 是排在型号前面的那行；给 title 就自成一组。 */
function PickFields({ brain, view: b, using, checked, lead, title, onPick }: { brain: Brain; view: BrainView; using: BrainPick | undefined; checked: string | undefined; lead?: ReactNode; title?: string; onPick: (p: BrainPick) => void }) {
  const models = pickableModels(b);
  const model = b.models.find(m => m.id === using?.model) ?? b.models[0];
  const effort = using?.effort ?? model?.defaultEffort ?? null;
  const tiered = model && model.efforts.length > 1 ? model : null;
  if (models.length <= 1 && !tiered && b.id !== 'claude') return null;
  const fields = <>
    {b.id === 'claude' && <div className="label-row"><RefreshClaude refresh={brain.refreshClaude} /></div>}
    {models.length > 1 && <div className="form-field">
      <span className="form-label">模型</span>
      <div className="info brain-models" role="radiogroup" aria-label="模型">
        {lead}
        {models.map(m => <button key={m.id} type="button" className="menu-item" role="radio" aria-checked={m.id === checked}
          onClick={() => { if (m.id !== checked) onPick({ model: m.id, effort: nextEffort(m, effort) }); }}>
          <span className="menu-check"><Icon name="check" /></span>{m.label}
        </button>)}
      </div>
    </div>}
    {tiered && <div className="form-field">
      <span className="form-label">思考档位</span>
      <Segmented label="思考档位" options={tiered.efforts.map(e => [e, e] as const)} value={effort ?? ''} onChange={e => { if (e !== effort) onPick({ model: tiered.id, effort: e }); }} />
    </div>}
  </>;
  return title === undefined ? fields : <section className="form brain-own" aria-label={title}>
    <h3 className="brain-own-title">{title}</h3>
    {fields}
  </section>;
}

/** 判断意图用的 Jev：模型、地址、密钥。存之前 core 真问一次，没过把原因写在按钮旁边。 */
export function IntentForm({ brain, data, onBack }: { brain: Brain; data: BrainResponse; onBack: () => void }) {
  const now = data.background.intent;
  const [draft, setDraft] = useState<IntentInput>(() => ({ model: now?.model ?? '', base_url: now?.base_url ?? data.background.intent_url, key: '' }));
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const set = <K extends keyof IntentInput>(key: K, value: IntentInput[K]) => { setDraft(d => ({ ...d, [key]: value })); setError(null); };
  const run = async (what: 'save' | 'remove') => {
    setBusy(what); setError(null);
    const failed = what === 'save' ? await brain.saveIntent({ ...draft, model: draft.model.trim(), base_url: draft.base_url.trim() }) : await brain.removeIntent();
    setBusy(null);
    if (failed === null) onBack(); else setError(failed);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (busy === null) void run('save'); };
  return <section className="thread" aria-label="意图" data-model-page="intent">
    <Head title="意图" sub="Jev" onBack={onBack} />
    <form className="thread-body form" onSubmit={submit}>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}model`}>模型 ID</label>
        <span className="field-box">
          <input id={`${ids}model`} className="mono" autoComplete="off" spellCheck={false} required value={draft.model} onChange={event => set('model', event.target.value)} />
        </span>
      </div>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}url`}>地址</label>
        <span className="field-box">
          <input id={`${ids}url`} className="mono" type="url" inputMode="url" autoComplete="off" spellCheck={false} required value={draft.base_url} onChange={event => set('base_url', event.target.value)} />
        </span>
      </div>
      <div className="form-field">
        <label className="form-label" htmlFor={`${ids}key`}>密钥</label>
        <KeyInput id={`${ids}key`} stored={now?.has_key ?? false} value={draft.key} onChange={key => set('key', key)} />
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="form-actions">
        {now && <button type="button" className="btn btn-danger form-remove" disabled={busy !== null} onClick={() => void run('remove')}>断开</button>}
        <button type="submit" className="btn btn-primary" disabled={busy !== null}>{busy === 'save' ? '连接中' : '保存'}</button>
      </div>
    </form>
  </section>;
}

/** 整理记忆用哪家：提供方一列单选，点了就换；用订阅 CLI 时下面接它的型号和档位，也是点了就换。 */
export function ConsolidatePage({ brain, data, onBack }: { brain: Brain; data: BrainResponse; onBack: () => void }) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const { value, options, pick } = data.background.consolidate;
  const cli = pick && data.brains.find(b => b.id === value);
  return <section className="thread" aria-label="整理记忆" data-model-page="consolidate">
    <Head title="整理记忆" onBack={onBack} />
    <div className="thread-body form">
      {brain.error && <p className="form-error" role="alert">{brain.error}</p>}
      <div className="form-field">
        <span className="form-label">提供方</span>
        <div className="info brain-models" role="radiogroup" aria-label="提供方">
          {options.map(o => <button key={o.id} type="button" className="menu-item" role="radio" aria-checked={o.id === value}
            onClick={() => { if (o.id !== value) brain.consolidate(o.id); }}>
            <span className="menu-check"><Icon name="check" /></span>{o.label}
          </button>)}
        </div>
      </div>
      {cli && value && <PickFields brain={brain} view={cli} using={pick} checked={pick.model} onPick={p => brain.consolidate(value, p)} />}
    </div>
  </section>;
}

/** 系统回复用哪家：「默认」跟当前大脑用同一个型号的 medium 档（没有就最低档）；点提供方、型号或档位当场切过去。 */
export function NoticePage({ brain, data, onBack }: { brain: Brain; data: BrainResponse; onBack: () => void }) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const { custom, value, options, pick } = data.background.notice;
  const cli = pick && data.brains.find(b => b.id === value);
  const resolvedModel = cli?.models.find(m => m.id === pick?.model);
  const defaultAside = custom ? '当前模型 medium 档'
    : [options.find(o => o.id === value)?.label, resolvedModel?.label ?? pick?.model, pick?.effort].filter(Boolean).join(' · ') || '当前模型 medium 档';
  return <section className="thread" aria-label="系统回复" data-model-page="notice">
    <Head title="系统回复" onBack={onBack} />
    <div className="thread-body form">
      {brain.error && <p className="form-error" role="alert">{brain.error}</p>}
      <div className="form-field">
        <span className="form-label">提供方</span>
        <div className="info brain-models" role="radiogroup" aria-label="提供方">
          <button type="button" className="menu-item" role="radio" aria-checked={!custom}
            onClick={() => { if (custom) brain.notice(null); }}>
            <span className="menu-check"><Icon name="check" /></span>默认
            <span className="menu-aside">{defaultAside}</span>
          </button>
          {options.map(o => <button key={o.id} type="button" className="menu-item" role="radio" aria-checked={custom && o.id === value}
            onClick={() => { if (!custom || o.id !== value) brain.notice(o.id); }}>
            <span className="menu-check"><Icon name="check" /></span>{o.label}
          </button>)}
        </div>
      </div>
      {cli && value && <PickFields brain={brain} view={cli} using={pick} checked={pick.model} onPick={p => brain.notice(value, p)} />}
    </div>
  </section>;
}
