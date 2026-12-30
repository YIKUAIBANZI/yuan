import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { BotPulseView, BotView, PulseRunView, PulseView } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { dailyLine, pastText } from './schedule-text.ts';
import { useNow } from './schedules-pane.tsx';
import { ThreadBody } from './thread-body.tsx';
import { TooLong, overAbout } from './too-long.tsx';

/** 元的每小时一拍，或者 bot 的每天一眼：右上角开关，最近几次一行一条，现在看一眼，底下跟它说。 */
export function PulseDetail({ pulse, bot, backLabel, timezone, onEnable, onLook, onBack, onTask, onJump, onSay }: {
  pulse: PulseView | BotPulseView;
  /** 是哪个 bot 的；元的是 null。 */
  bot: BotView | null; backLabel: string; timezone: string;
  /** 没切成、没看成就抛，那句话显在页里。 */
  onEnable: (enabled: boolean) => Promise<void>;
  /** 看完才算完。 */
  onLook: () => Promise<void>;
  onBack: () => void;
  /** 先做派出去的那件任务。 */
  onTask: (id: string) => void;
  /** 说了话的那次跳到对话里那条。 */
  onJump: (eventId: string) => void;
  onSay: (text: string) => void;
}) {
  const now = useNow();
  const [enabled, setEnabled] = useState(pulse.enabled);
  const [error, setError] = useState('');
  const [looking, setLooking] = useState(false);
  const [say, setSay] = useState('');
  useEffect(() => { setEnabled(pulse.enabled); }, [pulse.enabled]);
  const failed = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const toggle = () => {
    setEnabled(!enabled);
    setError('');
    onEnable(!enabled).catch((e: unknown) => { setEnabled(enabled); failed(e); });
  };
  const look = () => {
    setLooking(true);
    setError('');
    void onLook().catch(failed).finally(() => setLooking(false));
  };
  const over = overAbout('pulse', bot ? '每日检查' : '每小时检查', say.trim());
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (say.trim() === '' || over > 0) return;
    onSay(say.trim()); setSay('');
  };
  const talk = `给${bot?.name ?? '元'}发消息`;
  return <section className="thread sched-detail pulse-detail" aria-label="主动">
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label={backLabel} title={backLabel} onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">主动</span></h2>
        <p className="thread-sub">{bot && <span className="sched-bot" role="img" aria-label={bot.name} title={bot.name} data-sched-bot={bot.id}><Avatar name={bot.name} size="m" /></span>}{'max' in pulse ? `每小时 · 今天 ${pulse.today} / ${pulse.max}` : dailyLine(pulse, now, timezone)}</p>
      </div>
      <button type="button" className="switch" role="switch" aria-checked={enabled} aria-label={enabled ? '已开启' : '已关闭'} onClick={toggle} />
    </header>
    <ThreadBody>
      {error && <p className="form-error" role="alert">{error}</p>}
      <section className="ws-group" aria-label="最近">
        <div className="label-row">
          <h3 className="ws-group-title">最近</h3>
          <button type="button" className="btn" disabled={looking} onClick={look}>{looking ? '在看' : '立即检查'}</button>
        </div>
        {pulse.runs.length === 0 ? <p className="card-note">暂无</p>
          : <ul className="ws-rows">{pulse.runs.map(run => <li key={run.id}><RunRow run={run} now={now} timezone={timezone} onTask={onTask} onJump={onJump} /></li>)}</ul>}
      </section>
    </ThreadBody>
    <TooLong className="thread-error" over={over} />
    <form className="bar thread-input" onSubmit={submit}>
      <input className="bar-input" aria-label={talk} placeholder={talk} value={say} onChange={event => setSay(event.target.value)} />
      {say.trim() !== '' && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={over > 0}><Icon name="send" /></button>}
    </form>
  </section>;
}

function outcomeWord(run: PulseRunView): string {
  if (run.outcome === 'sent') return '已发送';
  if (run.outcome === 'silent') return run.kind === 'do' && run.ticket_id !== null ? '已派工' : '无需提醒';
  return run.outcome === 'failed' ? '失败' : '进行中';
}

/** 一次一行。派了活的打开那件任务，说了话的跳到对话里那条；别的只是一行字。 */
function RunRow({ run, now, timezone, onTask, onJump }: { run: PulseRunView; now: number; timezone: string; onTask: (id: string) => void; onJump: (eventId: string) => void }) {
  const lines = <span className="ws-row-lines">
    <span className="ws-row-title">{run.kind === 'do' ? `先做 · ${run.title ?? ''}` : run.kind === 'follow' ? run.title : '检查到的内容'}</span>
    <span className="ws-row-sub">{pastText(run.at, now, timezone)} · {outcomeWord(run)}</span>
  </span>;
  const { ticket_id: ticket, inbound_id: inbound } = run;
  const go = ticket !== null ? () => onTask(ticket) : run.outcome === 'sent' && inbound !== null ? () => onJump(inbound) : null;
  return go
    ? <button type="button" className="ws-row task-row" data-pulse-run={run.id} onClick={go}>{lines}</button>
    : <div className="ws-row task-row" data-pulse-run={run.id}>{lines}</div>;
}
