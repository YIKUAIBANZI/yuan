import { useState, type ReactNode } from 'react';
import { withoutAbout, type InboxItem, type MessageAbout, type TaskView, type WorkerEvent } from '@yuan/shared';
import { choices, streamingChoices } from '@yuan/shared/choices';
import { BubbleText } from './bubble-text.tsx';
import type { LocalMessage, Stream } from './chat-state.ts';
import { conclusionOf, conclusionText } from './conclusion.ts';
import { Icon, type IconName } from './icon.tsx';
import { LocalFiles } from './msg-files.tsx';
import { QuotedText } from './quoted-text.tsx';
import { StatusMark } from './status-mark.tsx';
import { taskText } from './task-thread.tsx';
import { useNow } from './schedules-pane.tsx';
import { markOf, progressOf, statusOf, workLine } from './ui-state.ts';

// 刚到的字淡入多久算落定。
const FRESH_MS = 700;


/** 滚到那一句、把焦点给它、底色闪一下。折在一行里的先展开。 */
export function reveal(node: HTMLElement): void {
  const fold = node.closest<HTMLElement>('.fold:not([data-open])');
  if (!fold) { land(node); return; }
  // 展开的动画走完位置才定得下来：跳过去时不播，当场撑开再滚。
  fold.style.transition = 'none';
  (fold.previousElementSibling as HTMLElement).click();
  requestAnimationFrame(() => { land(node); fold.style.transition = ''; });
}

function land(node: HTMLElement): void {
  node.scrollIntoView({ block: 'center' });
  node.focus({ preventScroll: true });
  node.dataset.flash = '';
  window.setTimeout(() => { delete node.dataset.flash; }, 1500);
}

/** 汇报句里的括号解释：默认收着，点「依据」才看。 */
export function Evidence({ lines }: { lines: string[] }) {
  const [open, setOpen] = useState(false);
  return <div className="msg-evidence">
    <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>依据</button>
    {open && <ul>{lines.map(line => <li key={line}>{line}</li>)}</ul>}
  </div>;
}

// 每个片段第一次见到的时刻，只留眼前这一轮的。放在组件外：一段换了摆放位置会重新挂载，淡入不该再播一遍。
const seenAt = new Map<string, number[]>();

/** 正在流出来的那条回复的一段：边到边排版，刚到的字淡入。只有还在出的最后一段算「流式回复」。 */
export function StreamText({ name, stream, full, part }: { name: string; stream: Stream; full: string; part: number }) {
  if (!seenAt.has(stream.turnId)) { seenAt.clear(); seenAt.set(stream.turnId, []); }
  const seen = seenAt.get(stream.turnId) as number[];
  const from = (stream.parts[part] as Stream['parts'][number]).from;
  const to = stream.parts[part + 1]?.from ?? stream.length;
  const raw = full.slice(from, to);
  const lead = raw.length - raw.trimStart().length;
  const now = performance.now();
  const fresh: number[] = [];
  let at = 0;
  stream.chunks.forEach((chunk, n) => {
    seen[n] ??= now;
    const start = Math.max(0, at - from - lead);
    if (now - (seen[n] as number) < FRESH_MS && at < to && at + chunk.length > from && fresh.at(-1) !== start) fresh.push(start);
    at += chunk.length;
  });
  const text = raw.trim();
  if (text === '') return null;
  const open = part === stream.parts.length - 1;
  // 末尾一行只有一两个「-」多半是横线还没打完，先不画，免得闪一下再变成新气泡。
  const shown = open ? streamingChoices(text.replace(/\n {0,3}-{1,2}$/, '').trimEnd()) : choices(text).text;
  if (shown === '') return null;
  return <article className="msg msg-yuan" aria-label={open ? '流式回复' : undefined} aria-busy={open || undefined}>
    <span className="visually-hidden">{name}：</span>
    <BubbleText text={shown} fresh={fresh} />
  </article>;
}

/** 元这一轮在忙、回复的字还没出来：回复要出现的地方先放一个只有三个点的气泡。 */
export function Typing({ name }: { name: string }) {
  return <article className="msg msg-yuan msg-typing" aria-label={`${name || '元'}在输入`}>
    <div className="msg-text" aria-hidden="true"><span /><span /><span /></div>
  </article>;
}

/** 主流里的任务行：状态点 + 任务名 + 最新一句；有没看过的进展挂一个点。工人事件本身不进主流。 */
export function TaskLine({ task, items, events, fresh, open, onOpen, onSteer }: { task: TaskView; items: InboxItem[]; events: WorkerEvent[]; fresh: boolean; open: boolean; onOpen: () => void; onSteer: () => void }) {
  const status = statusOf(task, items);
  const work = workLine(task, events, useNow());
  const tone = work.stuck ? 'wait' : status.tone;
  // 结论句和元的汇报句同一个生成器；依据在线程的结果卡里展开看。
  const conclusion = conclusionText(conclusionOf(task, items));
  const text = work.stuck ? work.text ?? conclusion : status.group === 'running' && task.status === 'running' && work.text ? `${conclusion} · ${work.text}` : conclusion;
  return <div className="taskline" data-tone={tone}>
    <button type="button" className="taskline-main" aria-label={`工人任务：${task.title}`} aria-current={open || undefined} data-task-id={task.id} data-status={task.status} onClick={onOpen}>
      <span className="taskline-icon"><StatusMark mark={markOf(task, items, work.stuck)} ratio={progressOf(task)} /></span>
      <span className="taskline-name">{task.title}</span>
      <span className="taskline-text">{taskText(text, task.title)}</span>
      {fresh && <span className="taskline-new" role="img" aria-label="有新进展" />}
    </button>
    {status.group === 'running' && <button type="button" className="msg-action taskline-steer" onClick={onSteer}>补一句</button>}
  </div>;
}

/** 这句话办成的东西（开的旁聊、建的 bot、加的定时）：一枚小签挂在气泡下面，点了过去。东西不在了（没有 to）就只是字。 */
export function Made({ kind, mark, title, note, label, to, onOpen }: { kind: 'side' | 'bot' | 'routine'; mark: ReactNode; title: string; note?: ReactNode; label?: string; to: string | undefined; onOpen: (to: string) => void }) {
  const inner = <>{mark}<span className="msg-ticket-title">{title}</span>{note}</>;
  return <div className="msg-tickets msg-made" data-made={kind}>{to !== undefined
    ? <button type="button" className="msg-ticket" data-to={to} aria-label={label} onClick={() => onOpen(to)}>{inner}</button>
    : <span className="msg-ticket">{inner}</span>}</div>;
}

/** 元开了条旁聊：点了切过去。收起了（找不到 now）就只是字。 */
export function SideLine({ opened, now, onOpen }: { opened: { conv: string; title: string }; now: string | null; onOpen: (conv: string) => void }) {
  const title = now ?? (opened.title || '新旁聊');
  return <Made kind="side" mark={<Icon name="channels" />} title={title} label={`去旁聊「${title}」`} to={now === null ? undefined : opened.conv} onOpen={onOpen} />;
}

const ABOUT_ICON: Record<MessageAbout['kind'], IconName> = { task: 'tasks', file: 'file', schedule: 'clock', pulse: 'clock', plan: 'tasks' };
/** 主人在右栏某件事底下说的话：气泡上面挂那件事，那件事还在就能点回去。 */
export function AboutTag({ about, onOpen }: { about: MessageAbout; onOpen?: (() => void) | null }) {
  const inner = <><Icon name={ABOUT_ICON[about.kind]} /><span className="msg-ticket-title">{about.title}</span></>;
  return <div className="msg-tickets msg-about">{onOpen
    ? <button type="button" className="msg-ticket" data-about={about.kind} onClick={onOpen}>{inner}</button>
    : <span className="msg-ticket" data-about={about.kind}>{inner}</span>}</div>;
}

/** tag：上面挂不挂它说的那件事（紧挨着上一句说的是同一件就不再挂）。 */
export function Outgoing({ item, tag, onRetry, onDiscard }: { item: LocalMessage; tag: boolean; onRetry: () => void; onDiscard: () => void }) {
  const text = withoutAbout(item.text, item.about);
  return (
    <article className="msg msg-banz" data-state={item.state} data-new="">
      <span className="visually-hidden">你：</span>
      {tag && item.about && <AboutTag about={item.about} />}
      {(item.files || item.folders) && <LocalFiles files={item.files} folders={item.folders} />}
      {text !== '' && <p className="msg-text"><QuotedText text={text} /></p>}
      <div className="msg-meta">
        {item.missing && <span className="msg-note msg-note-bad">附件{item.missing.map(name => `「${name}」`).join('')}没存下</span>}
        {(item.state === 'unconfirmed' || item.state === 'rejected') && <span className="msg-note msg-note-bad">{item.state === 'unconfirmed' ? '没有收到确认，可能未保存' : item.reason}<button className="msg-action" type="button" onClick={onRetry}>重发</button><button className="msg-action" type="button" onClick={onDiscard}>移除</button></span>}
      </div>
    </article>
  );
}
