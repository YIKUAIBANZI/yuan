import { useState } from 'react';
import type { BotProposal, ProposalState } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import type { Bots } from './bots.ts';
import { Made } from './chat-parts.tsx';

/** 元建了个 bot：点了切到它的对话。归档了（没有 conv）就只是字。 */
export function BotLine({ bot, onOpen }: { bot: { name: string; conv?: string }; onOpen: (conv: string) => void }) {
  return <Made kind="bot" mark={<Avatar name={bot.name} size="m" />} title={bot.name} label={`去和${bot.name}聊`} to={bot.conv} onOpen={onOpen} />;
}

/** 元提议设的 bot：话下面一张卡，主人点「创建」才建，点「不用」不建；定了以后收成一行。走到哪按 proposals 里这条 id 查，查不到当没定。 */
export function BotProposalCard({ proposal, bots, onOpen }: {
  proposal: BotProposal; bots: Pick<Bots, 'proposals' | 'approve' | 'reject'>; onOpen: (conv: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const known: ProposalState | undefined = bots.proposals.find(p => p.id === proposal.id);
  const state = known?.state ?? 'open';
  const act = (run: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    void run().then(() => setBusy(false), (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setBusy(false); });
  };
  const root = { 'data-proposal': proposal.id, 'data-state': state };
  // 建了以后可能改过名：照现在的名字画。
  if (known?.state === 'created') return <article className="bot-proposal" {...root}><BotLine bot={{ name: known.name, conv: known.conv }} onOpen={onOpen} /></article>;
  if (state === 'declined') return <article className="bot-proposal" {...root}><p className="taskline-pending">已取消创建「{proposal.name}」</p></article>;
  return <article className="bot-proposal bot-proposal-card" {...root} aria-busy={busy || undefined}>
    <div className="bot-proposal-who">
      <Avatar name={proposal.name} size="m" />
      <div className="bot-proposal-text">
        <h3 className="bot-proposal-name">{proposal.name}</h3>
        <p className="bot-proposal-role">{proposal.role}</p>
      </div>
    </div>
    {proposal.skills.length > 0 && <ul className="bot-proposal-skills">{proposal.skills.map(s => <li key={s}>{s}</li>)}</ul>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="bot-proposal-acts">
      <button type="button" className="btn" disabled={busy} onClick={() => act(() => bots.reject(proposal.id))}>忽略</button>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(() => bots.approve(proposal.id))}>创建</button>
    </div>
  </article>;
}
