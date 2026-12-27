import { useState } from 'react';
import type { RoutineProposal, ScheduleView } from '@yuan/shared';
import type { Bots } from './bots.ts';
import { Made } from './chat-parts.tsx';
import { Icon } from './icon.tsx';
import { cronText } from './schedule-text.ts';

/** bot 提议的定时：它那句话下面一张卡，到点交给它的原话给全文，主人点「添加」等于认了这段话。走到哪按 routines 里这条 id 查，查不到当没定。 */
export function RoutineCard({ proposal, bots, schedules, onSchedule }: {
  proposal: RoutineProposal; bots: Pick<Bots, 'routines' | 'addRoutine' | 'tryRoutine' | 'rejectRoutine'>;
  /** 加了以后从这里找那条日程；删掉了就只剩一行字。 */
  schedules: ScheduleView[]; onSchedule: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const known = bots.routines.find(r => r.id === proposal.id);
  const state = known?.state ?? 'open';
  if (state === 'replaced') return null;
  const act = (run: (id: string) => Promise<void>) => {
    setBusy(true);
    setError('');
    void run(proposal.id).then(() => setBusy(false), (e: unknown) => { setError(e instanceof Error ? e.message : String(e)); setBusy(false); });
  };
  const root = { 'data-routine': proposal.id, 'data-state': state };
  if (state === 'declined') return <article {...root}><p className="taskline-pending">已取消添加「{proposal.name}」</p></article>;
  if (state === 'added') {
    // 加了以后可能改过名字和时间：照日程现在的画。
    const live = schedules.find(s => s.id === known?.schedule_id);
    const when = cronText(live?.cron ?? proposal.cron);
    return <article {...root}><Made kind="routine" mark={<Icon name="clock" />} title={live?.name ?? proposal.name}
      note={<span className={when.raw ? 'mono' : undefined}>{when.text}</span>} to={live?.id} onOpen={onSchedule} /></article>;
  }
  const when = cronText(proposal.cron);
  return <article className="bot-proposal-card" {...root} aria-busy={busy || undefined}>
    <div className="bot-proposal-text">
      <h3 className="bot-proposal-name">{proposal.name}</h3>
      <p className={when.raw ? 'routine-when mono' : 'routine-when'}>{when.text}</p>
    </div>
    <p className="routine-prompt">{proposal.prompt}</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="bot-proposal-acts">
      <button type="button" className="btn" disabled={busy} onClick={() => act(bots.rejectRoutine)}>忽略</button>
      {!known?.tried && <button type="button" className="btn" disabled={busy} onClick={() => act(bots.tryRoutine)}>试运行</button>}
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(bots.addRoutine)}>添加</button>
    </div>
  </article>;
}
