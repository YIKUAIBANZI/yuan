// 记忆页的「口味」：元从主人的反应里归纳的规则。点开看证据，能否决。
import { useState } from 'react';
import type { TasteView } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { command, type BoardRead } from './task-thread.tsx';
import { formatThreadTime } from './thread-state.ts';

export function TasteGroup({ rules, read, onJump, onVetoed }: { rules: TasteView[]; read: BoardRead; onJump: (eventId: string) => void; onVetoed: (id: string) => void }) {
  return <section className="ws-group" aria-label="口味">
    <h3 className="ws-group-title">口味<span className="ws-count">{rules.length}</span></h3>
    <ul className="ws-rows">{rules.map(rule => <TasteRow key={rule.id} rule={rule} read={read} onJump={onJump} onVetoed={() => onVetoed(rule.id)} />)}</ul>
  </section>;
}

function TasteRow({ rule, read, onJump, onVetoed }: { rule: TasteView; read: BoardRead; onJump: (eventId: string) => void; onVetoed: () => void }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const veto = async () => {
    setError('');
    try { await command(read, `/api/taste/${encodeURIComponent(rule.id)}/veto`, {}); onVetoed(); } catch (e) { setError((e as Error).message); }
  };
  return <li>
    <div className="mem-row" data-taste={rule.id} data-status={rule.status} data-open={open ? '' : undefined}>
      <button type="button" className="mem-main" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="mem-text">{rule.rule}</span>
        {rule.status === 'candidate' && <span className="mem-tag">观察中 {rule.episodes}/{rule.need}</span>}
        <span className="mem-chevron" aria-hidden="true"><Icon name="chevron" /></span>
      </button>
      <div className="fold" data-open={open ? '' : undefined} inert={!open}><div>
        <div className="mem-src">
          {rule.evidence.map((ev, n) => <div key={n} className="taste-ev">
            <p className="mem-quote">{ev.quote}</p>
            <p className="mem-foot">
              <time>{formatThreadTime(ev.at)}</time>
              {ev.event_id && <button type="button" className="link-btn" onClick={() => onJump(ev.event_id as string)}>回到原话</button>}
            </p>
          </div>)}
          <p className="mem-foot"><button type="button" className="link-btn link-danger" onClick={() => void veto()}>否决</button></p>
        </div>
      </div></div>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </li>;
}
