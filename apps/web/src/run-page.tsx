import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { ACTIVITY_NOTE_MAX, ACTIVITY_SOURCES, ACTIVITY_WORDS } from '@yuan/shared';
import type { ActivityDetail, ActivityItem, ActivityRound, ActivityState } from '@yuan/shared';
import { imeKey } from './ime.ts';
import { getJson } from './get-json.ts';
import { useActivitiesChanged } from './activities.ts';
import { SaveState, useAutosave } from './autosave.tsx';
import { FileCards } from './file-card.tsx';
import { elapsedWords } from './format.ts';
import { Icon } from './icon.tsx';
import { Rate, sendRating, type Rating } from './rate.tsx';
import { pastText } from './schedule-text.ts';
import { useNow } from './schedules-pane.tsx';
import { StepsLine } from './steps-line.tsx';
import type { BoardRead } from './task-thread.tsx';
import { ThreadBody } from './thread-body.tsx';
import { TooLong, overLength } from './too-long.tsx';

const TONES: Partial<Record<ActivityState, string>> = { running: 'run', wait: 'wait', failed: 'bad' };

/** 从头一轮开始到最后一轮结束；还在跑的算到现在。 */
function spent({ state, rounds }: ActivityDetail, now: number): string | null {
  const [first, last] = [rounds[0], rounds.at(-1)];
  if (!first || !last) return null;
  const end = state === 'running' ? now : last.ended_at === null ? null : Date.parse(last.ended_at);
  const ms = end === null ? 0 : end - Date.parse(first.started_at);
  return ms < 1000 ? null : `用时 ${elapsedWords(ms)}`;
}

function facts({ rounds, role }: ActivityDetail): string {
  const models = [...new Set(rounds.flatMap(r => r.model ?? []))].join('、');
  const version = role && `岗位说明第 ${role.version} 版${role.version < role.latest ? `，现在是第 ${role.latest} 版` : ''}`;
  return [models, version].filter(Boolean).join(' · ');
}

/** 做过的一件事：结果、每一轮怎么走的、派出去的活、用的哪个模型哪版岗位说明；底下评价和「哪里不对」。 */
export function RunPage({ id, seed, read, timezone, hasTask, onBack, onFile, onTask, onJump, onMarked }: {
  id: string;
  /** 列表里那一行：详情读到之前先把标题画上。 */
  seed: ActivityItem | null;
  read: BoardRead; timezone: string; hasTask: (id: string) => boolean;
  onBack: () => void; onFile: (id: string) => void; onTask: (id: string) => void; onJump: (eventId: string, conv: string) => void;
  /** 评价或批注存上了：列表那行跟着变。 */
  onMarked: () => void;
}) {
  const now = useNow();
  const [detail, setDetail] = useState<ActivityDetail | 'loading' | 'failed' | 'gone'>('loading');
  // 主人动过输入框以后就以框里的为准，重读不冲掉。
  const [draft, setDraft] = useState<string | null>(null);
  const seq = useRef(0);
  const load = () => {
    const mine = ++seq.current;
    void getJson<ActivityDetail>(read, `/api/activities/${encodeURIComponent(id)}`).then(got => {
      const next = got.ok ? got.value : got.status === 404 ? 'gone' : null;
      if (mine === seq.current) setDetail(old => next ?? (old === 'loading' ? 'failed' : old));
    });
  };
  useEffect(load, [read, id]);
  useActivitiesChanged(load);
  const save = useAutosave(async note => {
    if (overLength(note.trim(), ACTIVITY_NOTE_MAX) > 0) return 'conflict';
    const response = await read(`/api/activities/${encodeURIComponent(id)}/note`, { method: 'PUT', body: JSON.stringify({ note }) });
    if (!response.ok) return 'failed';
    onMarked();
    return 'ok';
  });
  const known = typeof detail === 'object' ? detail : null;
  const head = known ?? (detail === 'gone' ? null : seed);
  const rate = async (of: ActivityDetail, next: Rating | null) => {
    const show = (rating: Rating | null) => setDetail(d => typeof d === 'object' ? { ...d, rating } : d);
    show(next);
    const sent = await sendRating(read, 'reply', of.rate_id, next).then(r => r.ok, () => false);
    if (sent) onMarked(); else show(of.rating);
  };
  const note = draft ?? known?.note ?? '';
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || event.shiftKey || imeKey(event)) return;
    event.preventDefault();
    save.flush();
  };
  const sub = head && [ACTIVITY_SOURCES[head.source], pastText(head.at, now, timezone), known && spent(known, now)].filter(Boolean).join(' · ');
  const fact = known && facts(known);
  return <section className="thread run-page" aria-label={head?.title ?? '活动'}>
    <header className="thread-head">
      <button type="button" className="icon-btn" aria-label="返回活动" title="返回活动" onClick={onBack}><Icon name="back" /></button>
      {head && <div className="thread-heading">
        <h2 className="thread-title"><span className="thread-title-text" title={head.title}>{head.title}</span></h2>
        <p className="thread-sub" data-tone={TONES[head.state]}><span className="thread-status">{ACTIVITY_WORDS[head.state]}</span> · {sub}</p>
      </div>}
      {/* 放在页头：在输入框旁边冒出来会把正打着的字挤得换行。 */}
      <SaveState status={save.status} onRetry={() => save.retry(note)} />
    </header>
    <ThreadBody>
      {detail === 'failed' && <p className="ws-empty" role="alert">活动读取失败</p>}
      {detail === 'gone' && <p className="ws-empty" role="status">该活动已不存在</p>}
      {known && <>
        {known.result !== null && <p className="run-result">{known.result}</p>}
        {known.rounds.map(round => <Round key={round.turn_id} round={round} when={known.rounds.length > 1 ? pastText(round.started_at, now, timezone) : null} read={read} onFile={onFile} onJump={onJump} />)}
        {known.tasks.length > 0 && <section className="ws-group" aria-label="派出的任务">
          <h3 className="ws-group-title">派出的任务</h3>
          <ul className="ws-rows">{known.tasks.map(task => {
            const line = <><span className="ws-row-title">{task.title}</span><span className="ws-row-meta">{task.word}</span></>;
            return <li key={task.id}>{hasTask(task.id)
              ? <button type="button" className="ws-row" data-row-task={task.id} onClick={() => onTask(task.id)}>{line}</button>
              : <div className="ws-row">{line}</div>}</li>;
          })}</ul>
        </section>}
        {fact && <p className="card-note">{fact}</p>}
      </>}
    </ThreadBody>
    <TooLong className="thread-error" over={overLength(note.trim(), ACTIVITY_NOTE_MAX)} max={ACTIVITY_NOTE_MAX} />
    {known && <div className="bar thread-input run-note">
      <Rate className="rate" value={known.rating} onRate={next => void rate(known, next)} />
      <textarea className="bar-input" rows={1} aria-label="补充反馈" placeholder="补充反馈" value={note}
        onChange={event => { setDraft(event.target.value); save.change(event.target.value); }} onBlur={save.flush} onKeyDown={onKeyDown} />
    </div>}
  </section>;
}

/** 一轮：谁叫起来的、那句话、做了哪几步、交了什么。when 只在不止一轮时给，拿它隔开。 */
function Round({ round, when, read, onFile, onJump }: { round: ActivityRound; when: string | null; read: BoardRead; onFile: (id: string) => void; onJump: (eventId: string, conv: string) => void }) {
  const { jump } = round;
  const label = [when, ACTIVITY_SOURCES[round.source]].filter(Boolean).join(' · ');
  return <section className="ws-group run-round" aria-label={label}>
    <div className="label-row"><h3 className="ws-group-title">{label}</h3>{jump && <button type="button" className="link-btn" onClick={() => onJump(jump.event_id, jump.conv)}>查查看对话</button>}</div>
    {round.said !== null && <p className="run-said">{round.said}</p>}
    <StepsLine steps={round.steps} defaultOpen />
    <FileCards files={round.files} read={read} openId={null} onOpen={onFile} />
  </section>;
}
