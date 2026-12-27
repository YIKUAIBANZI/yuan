// 推送审批卡上要推的东西：去向，再按 core 排好的顺序摆敏感文件、删除、元替你定的、diffstat。
import type { PushReviewSection, PushTarget } from '@yuan/shared';

const TITLES = { sensitive_added: '敏感文件', deleted: '删除', delegations: '元替你定的' } as const;

const empty = (s: PushReviewSection) => s.kind === 'diffstat' ? s.text.trim() === '' : s.items.length === 0;

export function PushReview({ push }: { push: PushTarget }) {
  return <div className="push-review">
    <p className="push-dest mono" aria-label="推到">{push.remote} {push.ref.replace(/^refs\/heads\//, '')}</p>
    {push.review.filter(s => !empty(s)).map(s => s.kind === 'diffstat'
      ? <pre key={s.kind} className="approval-cmd push-stat" data-section={s.kind}>{s.text}</pre>
      : <section key={s.kind} className="push-section" data-section={s.kind} data-tone={s.kind === 'sensitive_added' ? 'warn' : undefined} aria-label={TITLES[s.kind]}>
        <h4 className="push-title">{TITLES[s.kind]}</h4>
        {s.kind === 'delegations'
          ? <ul className="push-items">{s.items.map((d, i) => <li key={i} className="push-ask"><span>{d.question}</span>{d.answer !== null && <span className="push-answer">→ {d.answer}</span>}</li>)}</ul>
          : <ul className="push-items mono">{s.items.map(path => <li key={path}>{path}</li>)}</ul>}
      </section>)}
  </div>;
}
