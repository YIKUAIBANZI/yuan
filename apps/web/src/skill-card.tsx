import { useState } from 'react';
import type { SkillCard, SkillCardState } from '@yuan/shared';
import { Markdown } from './markdown.tsx';
import type { BoardRead } from './task-thread.tsx';

/** 元照别人写的东西存的技能：话下面一张卡，把那几步摆出来，主人点「学」才生效；定了以后收成一行。 */
export function SkillCardView({ card, state, read, onSettled }: { card: SkillCard; state: SkillCardState['state']; read: BoardRead; onSettled: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const root = { 'data-skill-card': card.id, 'data-state': state };
  if (state !== 'open') return <article {...root}><p className="taskline-pending">{state === 'learned' ? `已启用技能「${card.name}」` : `已忽略技能「${card.name}」`}</p></article>;
  const decide = async (verb: 'approve' | 'reject') => {
    setBusy(true); setError('');
    const r = await read(`/api/skills/pending/${encodeURIComponent(card.name)}/${verb}`, { method: 'POST', body: '{}' });
    if (!r.ok) setError((await r.json() as { error: string }).error);
    setBusy(false); onSettled();
  };
  return <article className="bot-proposal-card skill-card" {...root} aria-busy={busy || undefined}>
    <div className="bot-proposal-text">
      <h3 className="bot-proposal-name">{card.name}</h3>
      <p className="bot-proposal-role">{card.description}</p>
    </div>
    <div className="skill-doc"><Markdown text={card.body} /></div>
    {/^https?:\/\//.test(card.from)
      ? <a className="skill-card-from" href={card.from} target="_blank" rel="noreferrer">{card.from}</a>
      : <span className="skill-card-from">{card.from}</span>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="bot-proposal-acts">
      <button type="button" className="btn" disabled={busy} onClick={() => void decide('reject')}>忽略</button>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void decide('approve')}>启用</button>
    </div>
  </article>;
}
