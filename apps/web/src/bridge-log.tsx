import { Fragment, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Mark, names, type Contact } from './bridge-mark.tsx';
import type { Target } from './bridge-desk.tsx';
import { useCopied } from './copied.ts';
import { useHoldPlace } from './hold-place.ts';
import { Icon, type IconName } from './icon.tsx';
import { Markdown } from './markdown.tsx';
import { nextPinned } from './stick.ts';
import { clockTime } from './thread-state.ts';
import { timeDivider, type Tone } from './ui-state.ts';
import { useGutter } from './use-gutter.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

type Update = { text: string; status: string; created_at: number };
export type Item = {
  phase?: string; message_id: string; kind: string; state: string; text: string; created_at: number;
  reason: string | null; criteria: string | null; verdict: string | null; summary: string | null; updates: Update[];
};

// 只说还没完的：回了信就不再写「已回复」，信本身就在下面。
type Progress = { text: string; tone?: Tone };
const PROGRESS: Record<string, Progress> = {
  draft: { text: '待确认', tone: 'wait' }, cancelled: { text: '已取消' },
  queued: { text: '排队中', tone: 'run' }, preparing: { text: '准备发信', tone: 'run' }, sending: { text: '正在发信', tone: 'run' },
  sent: { text: '邮件已发出，等待回信', tone: 'run' }, unknown: { text: '没有收到发信确认，不会重发', tone: 'wait' },
  woken: { text: '已叫醒，等待取信', tone: 'run' }, read: { text: '已取信，等待回信', tone: 'run' },
  pending: { text: '已存入本机，等待领取' }, claimed: { text: '已领取', tone: 'run' },
};
/** 到期没人回时只改状态、没有回信，和对方回一句「没办成」分得开。 */
function progressOf(item: Item): Progress | null {
  if (item.state === 'failed') return item.updates.some(u => u.status === 'failed') ? null : { text: '等待回信超时', tone: 'bad' };
  return PROGRESS[item.state === 'dispatching' ? item.phase ?? 'queued' : item.state] ?? null;
}
const VERDICT: Record<string, { tone: Tone; icon: IconName; text: (name: string) => string }> = {
  accepted: { tone: 'done', icon: 'check', text: name => `${name}已验收` },
  revision: { tone: 'wait', icon: 'pencil', text: () => '需要修改' },
  uncertain: { tone: 'wait', icon: 'ring', text: () => '待核实' },
};

/** 和外部 AI 的那一列：你的话、元派的活、它的回信（按 Markdown 排），元验收的意见跟在回信下面。 */
export function BridgeLog({ items, contact, target, name, busy, decide, logRef, pinned }: {
  items: Item[]; contact: Contact; target: Target; name: string; busy: boolean; decide: (id: string, approve: boolean) => void;
  logRef: RefObject<HTMLDivElement | null>; pinned: RefObject<boolean>;
}) {
  useGutter(logRef);
  const lastTop = useRef(0);
  useHoldPlace(logRef, () => pinned.current, lastTop);
  const who = contact.name || names[target];
  let prev: string | undefined;
  const divider = (at: number) => {
    const current = new Date(at).toISOString();
    const text = timeDivider(prev, current);
    prev = current;
    return text && <p className="chat-time">{text}</p>;
  };
  return <div className="chat-log bridge-log" ref={logRef} role="log" aria-label={`${who}的对话`} tabIndex={0}
    onScroll={e => {
      const el = e.currentTarget; const top = el.scrollTop;
      if (top === lastTop.current) return;
      pinned.current = nextPinned(pinned.current, top < lastTop.current, el.scrollHeight - top - el.clientHeight, 60);
      lastTop.current = top;
    }}>
    <div className="chat-column">
      {/* 邮件连上的那句是元自己填的，不是对方说的话。 */}
      {contact.state === 'verified' && contact.transport !== 'mail' && contact.greeting && <Said who={who} text={contact.greeting} />}
      {items.map(item => <Fragment key={item.message_id}>
        {divider(item.created_at)}
        {item.kind === 'task'
          ? <TaskCard item={item} who={who} name={name} mark={<Mark target={target} contact={contact} />} busy={busy} decide={decide} />
          : <Mine item={item} />}
        {item.updates.map((u, n) => <Fragment key={n}>
          {divider(u.created_at)}
          {u.status === 'progress' ? <p className="bridge-progress">{u.text}</p> : <Said who={who} text={u.text} at={u.created_at} status={u.status} />}
        </Fragment>)}
        {item.kind === 'task' && item.state === 'done' && <Verdict item={item} name={name} />}
      </Fragment>)}
    </div>
  </div>;
}

/** 气泡旁悬停出来的：复制原文和几点几分。 */
function Bar({ text, at }: { text: string; at?: number }) {
  const [copied, copy] = useCopied();
  const time = at === undefined ? null : new Date(at).toISOString();
  return <span className="msg-side msg-bar">
    <button type="button" className="msg-bar-btn" aria-label="复制" title="复制" onClick={() => copy(text)}><Icon name={copied ? 'check' : 'copy'} /></button>
    {time && <time className="msg-when" dateTime={time}>{clockTime(time)}</time>}
  </span>;
}

function Mine({ item }: { item: Item }) {
  const progress = progressOf(item);
  return <article className="msg msg-banz" data-acts="">
    <span className="visually-hidden">你：</span>
    <div className="msg-row"><p className="msg-text">{item.text}</p><Bar text={item.text} at={item.created_at} /></div>
    {progress && <div className="msg-meta bridge-state" data-tone={progress.tone}>{progress.text}</div>}
  </article>;
}

function Said({ who, text, at, status }: { who: string; text: string; at?: number; status?: string }) {
  return <article className="msg msg-yuan" data-acts="">
    <span className="visually-hidden">{who}：</span>
    <div className="msg-row"><div className="msg-text"><Markdown text={text} /></div><Bar text={text} {...at !== undefined && { at }} /></div>
    {status === 'failed' && <div className="msg-meta bridge-state" data-tone="bad">未完成</div>}
    {status === 'needs_user' && <div className="msg-meta bridge-state" data-tone="wait">待补充</div>}
  </article>;
}

/** 元派给它的活：和元交给专岗的是同一张卡。等你确认时全摊开，派出去以后验收条件和理由收着。 */
function TaskCard({ item, who, name, mark, busy, decide }: { item: Item; who: string; name: string; mark: ReactNode; busy: boolean; decide: (id: string, approve: boolean) => void }) {
  const progress = progressOf(item);
  const draft = item.state === 'draft';
  return <article className="handoff bridge-task">
    <header className="handoff-head">
      <YuanAvatar state="idle" size="row" animated={false} /><span className="handoff-from">{name}派给</span>{mark}<span className="handoff-from">{who}</span>
      {progress && <span className="handoff-state" data-tone={progress.tone}>{progress.text}</span>}
    </header>
    <Markdown text={item.text} />
    {item.criteria && <More label="验收条件" text={item.criteria} open={draft} />}
    {item.reason && <More label={`为什么找${who}`} text={item.reason} open={draft} />}
    {draft && <div className="bot-proposal-acts">
      <button type="button" className="btn" disabled={busy} onClick={() => decide(item.message_id, false)}>取消</button>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => decide(item.message_id, true)}>确认派发</button>
    </div>}
  </article>;
}
function More({ label, text, open }: { label: string; text: string; open: boolean }) {
  return <details className="handoff-more" open={open}>
    <summary><span className="handoff-label">{label}</span><Icon name="chevron" /></summary>
    <Markdown text={text} />
  </details>;
}

function Verdict({ item, name }: { item: Item; name: string }) {
  const verdict = item.verdict ? VERDICT[item.verdict] : undefined;
  return <aside className="bridge-verdict" data-tone={verdict?.tone ?? 'run'}>
    <strong><Icon name={verdict?.icon ?? 'clock'} />{verdict ? verdict.text(name) : `等${name}验收`}</strong>
    {item.summary && <Markdown text={item.summary} />}
  </aside>;
}
