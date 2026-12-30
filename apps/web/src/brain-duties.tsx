// 设置 → 模型 → 分工里的几页：大脑（挑哪几家当大脑和先后，第一家打头；它当大脑时专门用的模型和档位）、意图（判断意图用的 Jev）、整理记忆和系统回复各用哪家。
// 次序、型号、档位点了当场生效；意图要 core 先试通才存，所以有保存钮。
import { useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { BrainPick, BrainResponse, BrainView, IntentInput } from '@yuan/shared';
import { pickableModels } from './bot-brain.ts';
import { BrainLine, DUTIES, enabledIds, useDragOrder } from './brain.tsx';
import type { Brain } from './brain.tsx';
import { Effort, nextEffort } from './brain-page.tsx';
import { Icon } from './icon.tsx';
import { KeyInput } from './model-form.tsx';
import { RefreshClaude } from './refresh-claude.tsx';
import { PageTitle, PushedPage } from './settings/page-parts.tsx';
import { Group, Pick, Why } from './settings/parts.tsx';

type PageProps = { brain: Brain; data: BrainResponse; onBack: () => void };

/** 分工的一页：标题就是那件事的名字。error 是 core 没答应时的那句。 */
function DutyPage({ duty, line, error, onBack, children }: { duty: keyof typeof DUTIES; line?: string; error?: string | null; onBack: () => void; children: ReactNode }) {
  return <PushedPage from="模型" label={DUTIES[duty]} onBack={onBack} data-model-page={duty}>
    <PageTitle line={line}>{DUTIES[duty]}</PageTitle>
    <Why text={error ?? null} />
    {children}
  </PushedPage>;
}

/** 先后次序：整行能拖（Alt+上下键也行）；点不是第一的那行就把它挪到第一，行尾移出。连着的其他几家点一下接到最后。
 *  下面是排第一那家当大脑时专门用的模型和档位。 */
export function BrainOrderPage({ brain, data, onBack }: PageProps) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const chain = data.chain;
  const drag = useDragOrder(chain, brain.setChain);
  const head = data.brains.find(b => b.id === chain[0]);
  const rest = enabledIds(data).flatMap(id => chain.includes(id) ? [] : data.brains.filter(b => b.id === id));
  return <DutyPage duty="brain-order" error={brain.error} onBack={onBack}>
    {chain.length > 0 && <Group title="先后次序">
      <ol className="brain-order" role="radiogroup" aria-label="先后次序" data-dragging={drag.active ? '' : undefined}>
        {chain.map((id, i) => {
          const b = data.brains.find(x => x.id === id);
          return b && <li key={id} className="brain-row" role="none" data-brain={id} data-transport={b.connection?.transport} {...drag.row(id, i)}>
            <button type="button" className="brain-main" role="radio" aria-checked={i === 0} aria-label={b.label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              onClick={() => { if (i > 0) brain.setChain([id, ...chain.filter(x => x !== id)]); }}>
              <BrainLine view={b} index={i} pick={b.brain_pick ?? b.pick} />
            </button>
            {chain.length > 1 && <button type="button" className="icon-btn set-remove" aria-label={`移出 ${b.label}`} title="移出"
              onClick={() => brain.setChain(chain.filter(x => x !== id))}><Icon name="close" /></button>}
          </li>;
        })}
      </ol>
    </Group>}
    {rest.length > 0 && <Group title="其他提供方">
      <ul className="brain-list" aria-label="其他提供方">
        {rest.map(b => <li key={b.id} className="brain-row" data-brain={b.id}>
          <button type="button" className="brain-main" aria-label={`添加 ${b.label}`} onClick={() => brain.setChain([...chain, b.id])}>
            <BrainLine view={b} /><Icon name="plus" />
          </button>
        </li>)}
      </ul>
    </Group>}
    {head && !head.unavailable && <BrainOwn brain={brain} view={head} />}
  </DutyPage>;
}

/** 这家当大脑时专门用的：「默认」是跟这家自己页里挑的走；档位落在实际用的型号上，「默认」时也能换。停用的型号不列，挑了 core 也不收。 */
function BrainOwn({ brain, view: b }: { brain: Brain; view: BrainView }) {
  const own = b.brain_pick;
  const fallback = b.models.find(m => m.id === b.pick?.model);
  return <PickFields brain={brain} view={b} title={b.label} using={own ?? b.pick} checked={own?.model} onPick={p => brain.brainPick(b.id, p)}
    lead={<Pick id="default" on={!own} label="默认" line={[fallback?.label, b.pick?.effort].filter(Boolean).join(' · ')} onPick={() => { if (own) brain.clearBrainPick(b.id); }} />} />;
}

/** 一家 CLI 的型号单选和思考档位；档位落在实际用的型号上。型号只有一个、档位也没得挑就什么都不画。
 * checked 是打勾的那个型号；lead 是排在型号前面的那行。 */
function PickFields({ brain, view: b, using, checked, lead, title = '模型', onPick }: { brain: Brain; view: BrainView; using: BrainPick | undefined; checked: string | undefined; lead?: ReactNode; title?: string; onPick: (p: BrainPick) => void }) {
  const models = pickableModels(b);
  const model = b.models.find(m => m.id === using?.model) ?? b.models[0];
  const effort = using?.effort ?? model?.defaultEffort ?? null;
  const tiered = model && model.efforts.length > 1 ? model : null;
  if (models.length <= 1 && !tiered && b.id !== 'claude') return null;
  return <section className="set-group" aria-label={title}>
    <div className="set-group-head"><h3 className="set-group-title">{title}</h3>{b.id === 'claude' && <RefreshClaude refresh={brain.refreshClaude} />}</div>
    {models.length > 1 && <div className="set-card" role="radiogroup" aria-label="模型">
      {lead}
      {models.map(m => <Pick key={m.id} id={m.id} on={m.id === checked} label={m.label} onPick={() => { if (m.id !== checked) onPick({ model: m.id, effort: nextEffort(m, effort) }); }} />)}
    </div>}
    {tiered && <div className="set-card"><Effort efforts={tiered.efforts} value={effort} onChange={e => onPick({ model: tiered.id, effort: e })} /></div>}
  </section>;
}

/** 判断意图用的 Jev：模型、地址、密钥。存之前 core 真问一次，没过把原因写在按钮旁边。 */
export function IntentForm({ brain, data, onBack }: PageProps) {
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
  return <DutyPage duty="intent" line="Jev" onBack={onBack}>
    <form className="form" onSubmit={submit}>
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
        {now && <button type="button" className="btn btn-danger form-remove" disabled={busy !== null} onClick={() => void run('remove')}>断开连接</button>}
        <button type="submit" className="btn btn-primary" disabled={busy !== null}>{busy === 'save' ? '连接中' : '保存'}</button>
      </div>
    </form>
  </DutyPage>;
}

/** 整理记忆用哪家：提供方一列单选，点了就换；用订阅 CLI 时下面接它的型号和档位，也是点了就换。 */
export function ConsolidatePage({ brain, data, onBack }: PageProps) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const { value, options, pick } = data.background.consolidate;
  const cli = pick && data.brains.find(b => b.id === value);
  return <DutyPage duty="consolidate" error={brain.error} onBack={onBack}>
    <Group title="提供方"><div role="radiogroup" aria-label="提供方">
      {options.map(o => <Pick key={o.id} id={o.id} on={o.id === value} label={o.label} onPick={() => { if (o.id !== value) brain.consolidate(o.id); }} />)}
    </div></Group>
    {cli && value && <PickFields brain={brain} view={cli} using={pick} checked={pick.model} onPick={p => brain.consolidate(value, p)} />}
  </DutyPage>;
}

/** 系统回复用哪家：「默认」跟当前大脑用同一个型号的 medium 档（没有就最低档）；点提供方、型号或档位当场切过去。 */
export function NoticePage({ brain, data, onBack }: PageProps) {
  const { clearError } = brain;
  useEffect(() => () => clearError(), [clearError]);
  const { custom, value, options, pick } = data.background.notice;
  const cli = pick && data.brains.find(b => b.id === value);
  const resolvedModel = cli?.models.find(m => m.id === pick?.model);
  const following = custom ? '' : [options.find(o => o.id === value)?.label, resolvedModel?.label ?? pick?.model, pick?.effort].filter(Boolean).join(' · ');
  return <DutyPage duty="notice" error={brain.error} onBack={onBack}>
    <Group title="提供方"><div role="radiogroup" aria-label="提供方">
      <Pick id="default" on={!custom} label="默认" line={following || '当前模型 medium 档'} onPick={() => { if (custom) brain.notice(null); }} />
      {options.map(o => <Pick key={o.id} id={o.id} on={custom && o.id === value} label={o.label} onPick={() => { if (!custom || o.id !== value) brain.notice(o.id); }} />)}
    </div></Group>
    {cli && value && <PickFields brain={brain} view={cli} using={pick} checked={pick.model} onPick={p => brain.notice(value, p)} />}
  </DutyPage>;
}
