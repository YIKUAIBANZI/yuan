import { Fragment, useEffect, useLayoutEffect, useRef } from 'react';
import type { OutputFile, PeerAsk, PlanStepView, PlanView } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import { useHoldPlace } from './hold-place.ts';
import { Icon } from './icon.tsx';
import { Markdown } from './markdown.tsx';
import { lastPart } from './paths.ts';
import { nextPinned } from './stick.ts';
import { judgingWord } from './ui-state.ts';
import type { WorkerLabel } from './workers.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

/** 有专岗接力的清单：主对话里一行进度，点开像群聊。 */
export const isRelay = (plan: PlanView) => plan.steps.some(s => s.bot);

const busy = (s: PlanStepView) => s.status === 'running' || s.status === 'judging';
const openAsk = (s: PlanStepView) => s.status === 'running' ? s.asks?.find(a => a.answer === undefined) : undefined;
/** 这一步此刻在干什么。 */
const doing = (s: PlanStepView, name: string) => {
  const ask = openAsk(s);
  return s.status === 'judging' ? judgingWord(name) : ask ? `在问${ask.to ?? name}` : `正在${s.title}`;
};

/** 建清单那句回话下面的一行，原地更新：谁做完了、谁在做什么、走到第几步。 */
export function RelayLine({ plan, name, workerLabel, onOpen }: { plan: PlanView; name: string; workerLabel: WorkerLabel; onOpen: () => void }) {
  const steps = plan.steps.filter(s => s.status !== 'dropped');
  const done = steps.filter(s => s.status === 'passed').length;
  const tone = plan.status === 'done' ? 'done' : plan.status === 'stopped' || steps.some(s => s.status === 'stopped') ? 'bad' : 'run';
  const who = (s: PlanStepView) => s.bot?.name ?? (s.worker ? workerLabel(s.worker) : s.title);
  return <div className="taskline relay-line" data-tone={tone}>
    <button type="button" className="taskline-main" data-relay={plan.id} aria-label={`${plan.title}，${done}/${steps.length}`} onClick={onOpen}>
      <span className="relay-steps">
        {steps.map(s => <span key={s.key} className="relay-step" data-status={s.status}>
          <span className="relay-who">{who(s)}</span>
          {s.status === 'passed' && <Icon name="check" />}
          {s.status === 'stopped' && <Icon name="cross" />}
          {busy(s) && plan.status === 'active' && <span className="relay-doing">{doing(s, name)}</span>}
        </span>)}
      </span>
      <span className="progress-count">{done}/{steps.length}</span>
    </button>
  </div>;
}

type Line = { at: string; key: string; who: string | null; to?: string; text: string; step?: PlanStepView };

/** 群里说过的话，按时间排。who 是 null 就是元说的。 */
export function relayLines(plan: PlanView, name: string, workerLabel: WorkerLabel): Line[] {
  const lines: Line[] = [];
  for (const s of plan.steps) {
    const who = s.bot?.name ?? (s.worker ? workerLabel(s.worker) : s.title);
    if (s.started_at) lines.push({ at: s.started_at, key: `${s.key}:start`, who: null, to: who, text: s.title });
    s.asks?.forEach((a: PeerAsk, n) => {
      lines.push({ at: a.at, key: `${s.key}:ask:${n}`, who, to: a.to ?? name, text: a.question });
      if (a.answer !== undefined) lines.push({ at: a.answered_at ?? a.at, key: `${s.key}:answer:${n}`, who: a.to, to: who, text: a.answer });
    });
    if (s.hand) lines.push({ at: s.ended_at ?? s.started_at ?? '', key: `${s.key}:hand`, who, text: s.hand.summary, step: s });
    else if (s.ended_at && s.note) lines.push({ at: s.ended_at, key: `${s.key}:note`, who, text: s.note });
  }
  return lines.map((line, n) => ({ line, n })).sort((a, b) => a.line.at.localeCompare(b.line.at) || a.n - b.n).map(x => x.line);
}

/** 群视图：谁接了什么、问了什么、交了什么，最后是还没轮到的人。 */
export function RelayLog({ plan, name, files, workerLabel, onFile, onTask }: {
  plan: PlanView; name: string; files: OutputFile[]; workerLabel: WorkerLabel; onFile: (id: string) => void; onTask: (id: string) => void;
}) {
  const live = plan.status === 'active' ? plan.steps.filter(busy) : [];
  const next = plan.status === 'active' ? plan.steps.filter(s => s.status === 'pending') : [];
  const label = (s: PlanStepView) => s.bot?.name ?? (s.worker ? workerLabel(s.worker) : s.title);
  const face = (who: string | null) => who === null ? <YuanAvatar state="idle" size="row" animated={false} /> : <Avatar name={who} size="row" />;
  const lines = relayLines(plan, name, workerLabel);
  // 打开就停在最新一句；人在底下时来了新的跟着走，翻上去看旧的时不拽回来。
  const box = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  useLayoutEffect(() => {
    const body = bodyRef.current = box.current?.closest<HTMLElement>('.thread-body') as HTMLElement;
    if (!atEnd.current) return;
    body.scrollTop = body.scrollHeight;
    lastTop.current = body.scrollTop;
  });
  // 滚动的那一框是清单页的，不归这里画。
  useEffect(() => {
    const body = bodyRef.current as HTMLElement;
    const onScroll = () => {
      if (body.scrollTop === lastTop.current) return;
      atEnd.current = nextPinned(atEnd.current, body.scrollTop < lastTop.current, body.scrollHeight - body.scrollTop - body.clientHeight, 2);
      lastTop.current = body.scrollTop;
    };
    body.addEventListener('scroll', onScroll);
    return () => body.removeEventListener('scroll', onScroll);
  }, []);
  useHoldPlace(bodyRef, () => atEnd.current, lastTop);
  return <section ref={box} className="relay-log" aria-label="群">
    {lines.map(line => {
      const hand = line.step?.hand;
      const short = hand?.checks.filter(c => c.met !== 'yes') ?? [];
      return <article key={line.key} className="relay-msg" data-relay-line={line.key}>
        {face(line.who)}
        <div className="relay-said">
          <p className="relay-name">{line.who ?? name}{line.to && <span className="relay-to"> → {line.to}</span>}</p>
          <div className="msg-text"><Markdown text={line.text} />
            {hand && (short.length > 0 || hand.open.length > 0) && <ul className="handoff-list relay-short">
              {short.map(c => <li key={c.item}>{c.item}：{c.met === 'no' ? '没做到' : '没核到'}{c.how && `，${c.how}`}</li>)}
              {hand.open.map(o => <li key={o}>{o}</li>)}
            </ul>}
          </div>
          {hand?.outputs.map(o => {
            const file = files.find(f => f.path === o.path);
            const text = lastPart(o.path);
            return <Fragment key={o.path}>{file
              ? <button type="button" className="relay-file" data-row-file={file.id} onClick={() => onFile(file.id)}><Icon name="file" />{text}</button>
              : <span className="relay-file"><Icon name="file" />{text}</span>}</Fragment>;
          })}
        </div>
      </article>;
    })}
    {live.map(s => <article key={s.key} className="relay-msg" data-relay-live={s.key}>
      {face(label(s))}
      {s.ticket_id !== null && s.status === 'running'
        ? <button type="button" className="relay-now" data-row-task={s.ticket_id} onClick={() => onTask(s.ticket_id as string)}>{doing(s, name)}</button>
        : <span className="relay-now">{doing(s, name)}</span>}
    </article>)}
    {next.length > 0 && <p className="relay-next">{next.map(label).join('、')} 尚未开始</p>}
  </section>;
}
