// 一家的型号：点行设成默认，星标常用，开关停用，拖动排先后。后三样整份交给 core，按现在这列算。
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { BrainModelPrefs, BrainModelView, BrainView } from '@yuan/shared';
import { useDragOrder } from './brain.tsx';
import type { Brain } from './brain.tsx';
import { nextEffort } from './brain-page.tsx';
import { Icon } from './icon.tsx';
import { Fold, Switch, Why } from './settings/parts.tsx';

const ids = (models: BrainModelView[], has: (m: BrainModelView) => boolean) => models.filter(has).map(m => m.id);
const flip = (list: string[], id: string) => list.includes(id) ? list.filter(x => x !== id) : [...list, id];

export function ProviderModels({ brain, view: b, action }: { brain: Brain; view: BrainView; action?: ReactNode }) {
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const models = b.models;
  const visible = models.filter(m => !(m.hidden && m.off));
  const folded = models.filter(m => m.hidden && m.off);
  const many = models.length > 1;
  const dragMany = visible.length > 1;
  const now: BrainModelPrefs = { off: ids(models, m => !!m.off), starred: ids(models, m => !!m.starred), order: models.map(m => m.id) };
  const submit = async (next: Partial<BrainModelPrefs>) => { setError(null); setError(await brain.modelPrefs(b.id, { ...now, ...next })); };
  const drag = useDragOrder(visible.map(m => m.id), order => void submit({ order: [...order, ...folded.map(m => m.id)] }));
  const renderRow = (m: BrainModelView, i: number, draggable: boolean) => (
    <li key={m.id} className="prov-model" role="none" data-model={m.id} data-off={m.off ? '' : undefined} data-hidden={m.hidden ? '' : undefined}
      {...(draggable ? drag.row(m.id, i) : {})}>
      {draggable && dragMany && <span className="prov-grip" aria-hidden="true"><Icon name="grip" /></span>}
      <button type="button" className="icon-btn prov-star" aria-pressed={!!m.starred} aria-label={`常用 ${m.label}`} title="常用"
        onClick={() => void submit({ starred: flip(now.starred, m.id) })}><Icon name={m.starred ? 'starOn' : 'star'} /></button>
      <button type="button" className="prov-model-main" role="radio" aria-checked={m.id === b.pick?.model} aria-label={m.label} disabled={!!m.off}
        aria-keyshortcuts={draggable && dragMany ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        onClick={() => { if (m.id !== b.pick?.model) brain.pick(b.id, { model: m.id, effort: nextEffort(m, b.pick?.effort ?? null) }); }}>
        <span className="prov-model-name">{m.label}</span>
        {m.id !== m.label && <span className="prov-model-id">{m.id}</span>}
        {m.id === b.pick?.model && <span className="prov-default">默认</span>}
      </button>
      {many && <Switch on={!m.off} label={`启用 ${m.label}`} onToggle={() => void submit({ off: flip(now.off, m.id) })} />}
    </li>
  );
  return <section className="set-group" aria-label="型号">
    <div className="set-group-head"><h3 className="set-group-title">型号</h3>{action}</div>
    {models.length > 0 && <div className="set-card">
      {visible.length > 0 && <ol className="prov-models" role="radiogroup" aria-label="模型" data-dragging={drag.active ? '' : undefined} data-many={dragMany ? '' : undefined}>
        {visible.map((m, i) => renderRow(m, i, true))}
      </ol>}
      {folded.length > 0 && <>
        <Fold label="隐藏的型号" value={`${folded.length} 个`} open={showHidden} onToggle={() => setShowHidden(v => !v)} />
        {showHidden && <ul className="prov-models prov-models-hidden" aria-label="隐藏的型号">{folded.map((m, i) => renderRow(m, i, false))}</ul>}
      </>}
    </div>}
    <Why text={error} />
  </section>;
}
