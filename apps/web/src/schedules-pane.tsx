import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { BotView, PulseView, ScheduleRun, ScheduleView } from '@yuan/shared';
import { SaveState, useAutosave } from './autosave.tsx';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { useReminders } from './notebook.tsx';
import { groupByOwner, nextText, pastText, runTitle, sortSchedules, subLine, timeLine, type BotRow } from './schedule-text.ts';
import { tryWrite } from './settings/use-settings.ts';
import { ThreadBody } from './thread-body.tsx';
import { TooLong, overAbout, overText } from './too-long.tsx';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
export type Schedules = ScheduleView[] | 'loading' | 'failed';

/** 「下次时间」按现在算，半分钟走一格。 */
export function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(t); }, []);
  return now;
}

/** bot 的定时带着它那条对话；对不上 bot 的（元的、bot 不在了的）是 null。 */
export const botOf = (s: ScheduleView, bots: BotView[]) => s.conv === null ? null : bots.find(b => b.conv === s.conv) ?? null;

/** 「今天 2 / 4 · 上次 今天 9:05」；关着只写「关着」。 */
function pulseLine(p: PulseView, now: number, timezone: string): string {
  if (!p.enabled) return '已关闭';
  const count = `今天 ${p.today} / ${p.max}`;
  return p.last_at === null ? count : `${count} · 上次 ${pastText(p.last_at, now, timezone)}`;
}

function ScheduleRow({ schedule, now, timezone, onOpen }: { schedule: ScheduleView; now: number; timezone: string; onOpen: (id: string) => void }) {
  return <button type="button" className="ws-row task-row" data-schedule={schedule.id} data-dim={schedule.enabled ? undefined : ''} onClick={() => onOpen(schedule.id)}>
    <span className="row-mark"><Icon name="clock" /></span>
    <span className="ws-row-lines"><span className="ws-row-title">{schedule.name}</span><span className="ws-row-sub">{subLine(schedule, now, timezone)}</span></span>
  </button>;
}

/** 总览里的一个 bot：它开着的定时叫什么、每天看不看一眼，行尾是最近一次什么时候响。 */
function BotLine({ row: { bot, on, next }, now, timezone, onOpen }: { row: BotRow; now: number; timezone: string; onOpen: (id: string) => void }) {
  const line = [on.map(s => s.name).join('、'), bot.pulse.enabled && '每日检查'].filter(Boolean).join(' · ');
  return <button type="button" className="ws-row task-row" data-bot-row={bot.id} data-dim={line ? undefined : ''} onClick={() => onOpen(bot.id)}>
    <span className="row-mark"><Avatar name={bot.name} size="m" /></span>
    <span className="ws-row-lines"><span className="ws-row-title">{bot.name}</span><span className="ws-row-sub">{line || '已关闭'}</span></span>
    {next !== null && <span className="task-row-time">{nextText(next, now, timezone)}</span>}
  </button>;
}

/** 任务面板的「定时」页，按是谁的分三组：主人设的（提醒和定时排在一起）、元自带的、每个 bot 一行。 */
export function SchedulesPane({ schedules, bots, pulse, timezone, onOpen, onPulse, onBot }: {
  schedules: Schedules; bots: BotView[]; timezone: string;
  /** 元的每小时一拍；还没读到是 null，不画。 */
  pulse: PulseView | null; onPulse: () => void; onOpen: (id: string) => void; onBot: (id: string) => void;
}) {
  const now = useNow();
  const reminders = useReminders();
  const ready = Array.isArray(schedules);
  const groups = groupByOwner(ready ? schedules : [], reminders.notes ?? [], ready ? bots : []);
  return <><div className="ws-groups task-groups sched-groups" aria-label="日程">
    <section className="ws-group" aria-label="我的安排" data-group="mine">
      <div className="label-row sched-head"><h3 className="ws-group-title">我的安排</h3>
        <button type="button" className="link-btn" data-row-note="history" onClick={() => reminders.open('history')}>历史</button>
        <button type="button" className="icon-btn" data-row-note="remind" aria-label="新建提醒" title="新建提醒" onClick={() => reminders.open('remind')}><Icon name="plus" /></button>
      </div>
      <ul className="ws-rows">{groups.mine.map(row => {
        if ('schedule' in row) return <li key={row.schedule.id}><ScheduleRow schedule={row.schedule} now={now} timezone={timezone} onOpen={onOpen} /></li>;
        const { note } = row;
        const page = note.recent_id ?? note.id;
        return <li key={note.id} className="suggest-item">
          <button type="button" className="ws-row task-row" data-row-note={page} onClick={() => reminders.open(page)}>
            <span className="row-mark"><Icon name="bell" /></span>
            <span className="ws-row-lines"><span className="ws-row-title">{note.name}</span><span className="ws-row-sub">{nextText(note.at, now, timezone)}</span></span>
          </button>
          <button type="button" className="icon-btn suggest-drop" aria-label="取消提醒" title="取消提醒" onClick={() => reminders.cancel(note)}><Icon name="cross" /></button>
        </li>;
      })}</ul>
      {ready && reminders.notes && groups.mine.length === 0 && <p className="card-note">暂无</p>}
      {reminders.error && <p className="form-error" role="alert">{reminders.error}</p>}
    </section>
    {(pulse || groups.yuan.length > 0) && <section className="ws-group" aria-label="内置" data-group="yuan">
      <h3 className="ws-group-title">内置</h3>
      <ul className="ws-rows">
        {pulse && <li><button type="button" className="ws-row task-row" data-pulse="" data-dim={pulse.enabled ? undefined : ''} onClick={onPulse}>
          <span className="row-mark"><Icon name="runtime" /></span>
          <span className="ws-row-lines"><span className="ws-row-title">每小时检查</span><span className="ws-row-sub">{pulseLine(pulse, now, timezone)}</span></span>
        </button></li>}
        {groups.yuan.map(s => <li key={s.id}><ScheduleRow schedule={s} now={now} timezone={timezone} onOpen={onOpen} /></li>)}
      </ul>
    </section>}
    {groups.bots.length > 0 && <section className="ws-group" aria-label="bot" data-group="bots">
      <h3 className="ws-group-title">bot<span className="ws-count">{groups.bots.length}</span></h3>
      <ul className="ws-rows">{groups.bots.map(row => <li key={row.bot.id}><BotLine row={row} now={now} timezone={timezone} onOpen={onBot} /></li>)}</ul>
    </section>}
  </div>
  {schedules === 'loading' && <p className="ws-empty" role="status">正在读取日程</p>}
  {schedules === 'failed' && <p className="ws-empty" role="alert">日程读取失败</p>}</>;
}

/** 一个 bot 的「定时」页：上面是它每天那一眼，下面是它的定时。 */
export function BotSchedules({ bot, schedules, timezone, onPulse, onOpen, onAdd }: {
  bot: BotView;
  /** 所有的定时，这里挑出它的。 */
  schedules: Schedules; timezone: string; onPulse: () => void; onOpen: (id: string) => void; onAdd: () => void;
}) {
  const now = useNow();
  const { enabled, last_at } = bot.pulse;
  const state = !enabled ? '已关闭' : last_at === null ? '已开启' : `已开启 · 上次 ${pastText(last_at, now, timezone)}`;
  const own = Array.isArray(schedules) ? sortSchedules(schedules.filter(s => s.conv === bot.conv)) : null;
  return <>
    <section className="ws-group" aria-label="主动" data-group="pulse">
      <h3 className="ws-group-title">主动</h3>
      <button type="button" className="ws-row task-row" data-page="bot-pulse" data-dim={enabled ? undefined : ''} onClick={onPulse}>
        <span className="row-mark"><Icon name="runtime" /></span>
        <span className="ws-row-lines"><span className="ws-row-title">每日检查</span><span className="ws-row-sub">{state}</span></span>
      </button>
    </section>
    <section className="ws-group" aria-label="定时" data-group="own">
      <div className="label-row sched-head"><h3 className="ws-group-title">定时</h3>
        <button type="button" className="icon-btn" aria-label="新建定时" title="新建定时" onClick={onAdd}><Icon name="plus" /></button>
      </div>
      {own && own.length > 0 && <ul className="ws-rows">{own.map(s => <li key={s.id}><ScheduleRow schedule={s} now={now} timezone={timezone} onOpen={onOpen} /></li>)}</ul>}
      {own?.length === 0 && <p className="card-note">暂无</p>}
      {schedules === 'loading' && <p className="card-note" role="status">正在读取日程</p>}
      {schedules === 'failed' && <p className="form-error" role="alert">日程读取失败</p>}
    </section>
  </>;
}

/** 日程详情：提示词就地改、自动存；最近七次一排点；现在跑一次；右上角开关；最底下删除（两步）。时间、名字在底下跟元说。 */
export function ScheduleDetail({ schedule, bot, timezone, read, merge, onBack, onDeleted, onJump, onSay }: {
  schedule: ScheduleView;
  /** 是哪个 bot 的；元的是 null。底下那句话跟它说。 */
  bot: BotView | null;
  timezone: string; read: Read; merge: (view: ScheduleView) => void; onBack: () => void;
  /** 删掉了：core 不推事件，列表由这里摘掉。 */
  onDeleted: () => void;
  /** 跳到某次运行在对话里的那条回复。 */
  onJump: (eventId: string) => void;
  onSay: (text: string) => void;
}) {
  const now = useNow();
  const [prompt, setPrompt] = useState(schedule.prompt);
  const [enabled, setEnabled] = useState(schedule.enabled);
  const [switchError, setSwitchError] = useState(false);
  const [running, setRunning] = useState(schedule.runs.some(r => r.status === 'running'));
  const [say, setSay] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const lastPrompt = useRef(schedule.prompt);
  const save = useAutosave(async text => {
    // 超了不存，框底下写着超了多少；删到够短自己接着存。
    if (overText(text) > 0) return 'conflict';
    const response = await read(`/api/schedules/${schedule.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: text }) });
    if (!response.ok) return 'failed';
    merge(await response.json() as ScheduleView);
    return 'ok';
  });
  // 在跑的状态跟着推来的 runs 走。
  useEffect(() => { setRunning(schedule.runs.some(r => r.status === 'running')); }, [schedule.runs]);
  useEffect(() => { setEnabled(schedule.enabled); }, [schedule.enabled]);
  const toggle = async () => {
    const next = !enabled;
    setEnabled(next);
    setSwitchError(false);
    const response = await read(`/api/schedules/${schedule.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: next }) }).catch(() => null);
    if (response?.ok) { merge(await response.json() as ScheduleView); return; }
    setEnabled(!next);
    setSwitchError(true);
    window.setTimeout(() => setSwitchError(false), 3000);
  };
  const runNow = async () => {
    setRunning(true);
    if (await tryWrite(read, `/api/schedules/${schedule.id}/run`, 'POST') !== null) setRunning(false);
  };
  const remove = async () => {
    setConfirm(false); setDeleteError('');
    const why = await tryWrite(read, `/api/schedules/${schedule.id}`, 'DELETE');
    if (why === null) onDeleted(); else setDeleteError(why);
  };
  const over = overAbout('schedule', schedule.name, say.trim());
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (say.trim() === '' || over > 0) return;
    onSay(say.trim()); setSay('');
  };
  const line = timeLine({ ...schedule, enabled }, now, timezone);
  const talk = `给${bot?.name ?? '元'}发消息`;
  return <section className="thread sched-detail" aria-label={schedule.name}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回定时" title="返回定时" onClick={onBack}><Icon name="back" /></button>
      <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text">{schedule.name}</span></h2>
        {switchError
          ? <p className="thread-sub" data-tone="bad" role="alert">切换失败</p>
          : <p className="thread-sub">{bot && <span className="sched-bot" role="img" aria-label={bot.name} title={bot.name} data-sched-bot={bot.id}><Avatar name={bot.name} size="m" /></span>}{line.raw ? <code className="mono">{line.head}</code> : line.head} · {line.tail}</p>}
      </div>
      <button type="button" className="switch" role="switch" aria-checked={enabled} aria-label={enabled ? '已开启' : '已关闭'} onClick={() => void toggle()} />
    </header>
    <ThreadBody>
      <section className="ws-group" aria-label="提示词">
        <div className="label-row"><h3 className="ws-group-title">提示词</h3><SaveState status={save.status} onRetry={() => save.retry(prompt)} /></div>
        <textarea className="prompt" aria-label="提示词" value={prompt}
          onChange={event => { setPrompt(event.target.value); lastPrompt.current = event.target.value; save.change(event.target.value); }}
          onBlur={save.flush} />
        <TooLong over={overText(prompt)} />
      </section>
      <section className="ws-group" aria-label="最近 7 次">
        <div className="label-row"><h3 className="ws-group-title">最近 7 次</h3></div>
        <div className="runs-row">
          {schedule.runs.length === 0 ? <span className="card-note">暂无运行记录</span>
            : <ul className="runs">{schedule.runs.map(run => <li key={run.id}><RunDot run={run} timezone={timezone} onJump={onJump} /></li>)}</ul>}
          <button type="button" className="btn" disabled={running} onClick={() => void runNow()}>{running ? '运行中' : '立即运行'}</button>
        </div>
      </section>
      <div className="sched-delete">
        {confirm
          ? <p className="confirm-inline" role="group" aria-label="确认删除">删除这个日程？<button type="button" className="link-btn link-danger" onClick={() => void remove()}>删除</button><button type="button" className="link-btn" onClick={() => setConfirm(false)}>取消</button></p>
          : <button type="button" className="link-btn link-danger" onClick={() => setConfirm(true)}>删除</button>}
        {deleteError && <p className="form-error" role="alert">{deleteError}</p>}
      </div>
    </ThreadBody>
    <TooLong className="thread-error" over={over} />
    <form className="bar thread-input" onSubmit={submit}>
      <input className="bar-input" aria-label={talk} placeholder={talk} value={say} onChange={event => setSay(event.target.value)} />
      {say.trim() !== '' && <button className="bar-go" type="submit" aria-label="发送" title="发送" disabled={over > 0}><Icon name="send" /></button>}
    </form>
  </section>;
}

/** 一次运行一个点。发了话的那次点得动，跳到对话里那条；别的只是个记号。 */
function RunDot({ run, timezone, onJump }: { run: ScheduleRun; timezone: string; onJump: (eventId: string) => void }) {
  const title = runTitle(run, timezone);
  const mark = run.status === 'failed' ? <Icon name="cross" /> : null;
  const target = run.status === 'sent' ? run.inbound_id : null;
  return target
    ? <button type="button" className="run" data-status={run.status} title={title} aria-label={title} onClick={() => onJump(target)}>{mark}</button>
    : <span role="img" className="run" data-status={run.status} title={title} aria-label={title}>{mark}</span>;
}
