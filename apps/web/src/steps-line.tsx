import { useState } from 'react';
import { stepSummaryParts } from '@yuan/shared';
import type { AgentStep } from '@yuan/shared';
import { Icon } from './icon.tsx';
import { summaryText } from './format.ts';

const row = (s: AgentStep) => <>
  <span className="step-icon" aria-hidden="true">{s.status === 'done' ? <Icon name="check" /> : s.status === 'failed' ? <Icon name="cross" /> : <span className="pulse-ring" />}</span>
  <span className="step-verb">{s.verb}</span>
  <span className="step-arg">{s.title}</span>
</>;

/** 回复上方的一行摘要：默认收起（做的时候也是），活动详情里默认展开；点开是逐步清单，有 detail 的步骤再点开看参数和结果。 */
export function StepsLine({ steps, defaultOpen = false }: { steps: AgentStep[]; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [openStep, setOpenStep] = useState<string | null>(null);
  if (!steps.length) return null;
  const parts = stepSummaryParts(steps);
  const running = steps.some(s => s.status === 'running');
  return <div className="steps" data-running={running || undefined}>
    <button type="button" className="steps-line" aria-expanded={open} aria-label={summaryText(parts)} onClick={() => setOpen(!open)}>
      <span className="steps-text">{parts.map((p, i) => <span key={i} className="steps-part" data-tone={p.tone}>{p.text}</span>)}</span>
      {running && <span className="pulse-ring" aria-hidden="true" />}
      <span className="steps-chevron" aria-hidden="true"><Icon name="chevron" /></span>
    </button>
    <div className="fold" data-open={open ? '' : undefined} inert={!open}><div>
      <ul className="steps-list">
        {steps.map(s => {
          const expanded = openStep === s.id;
          return <li key={s.id} className="step" data-status={s.status}>
            {s.detail
              ? <button type="button" className="step-row" aria-expanded={expanded} onClick={() => setOpenStep(expanded ? null : s.id)}>{row(s)}</button>
              : <div className="step-row">{row(s)}</div>}
            {expanded && <pre className="step-detail">{s.detail}</pre>}
          </li>;
        })}
      </ul>
    </div></div>
  </div>;
}
