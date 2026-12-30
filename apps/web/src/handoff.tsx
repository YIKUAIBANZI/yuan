import type { Handoff, InboxItem, TaskBot, TaskView } from '@yuan/shared';
import { Avatar } from './avatar.tsx';
import { Icon } from './icon.tsx';
import { Markdown } from './markdown.tsx';
import { botState, statusOf } from './ui-state.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

/** bot 那条对话里元交来的东西：一张票（做什么、交什么，验收和背景收着），或元答它、补给它的一句。 */
export function HandoffCard({ eventId, handoff, task, items, from, fresh }: {
  eventId: string; handoff: Handoff; task: TaskView | undefined; items: InboxItem[]; from: string; fresh: boolean;
}) {
  const status = task && statusOf(task, items);
  const peer = 'from' in handoff ? handoff.from : undefined;
  const head = <header className="handoff-head">
    {peer ? <Avatar name={peer} size="row" /> : <YuanAvatar state="idle" size="row" animated={false} />}
    <span className="handoff-from">{handoff.kind === 'ticket' ? `${from}交来` : handoff.kind === 'steer' ? `${from}补充` : handoff.kind === 'ask' ? `${handoff.from}问` : `${handoff.from ?? from}答`}</span>
    {handoff.kind === 'ticket' && status && <span className="handoff-state" data-tone={status.tone}>{status.text}</span>}
  </header>;
  const common = { id: `message-${eventId}`, 'data-message-id': eventId, tabIndex: -1, 'data-ticket-id': handoff.ticket_id, 'data-new': fresh ? '' : undefined };
  if (handoff.kind !== 'ticket') {
    return <article {...common} className="handoff" data-handoff={handoff.kind}>
      {head}
      <div className="handoff-body"><Markdown text={handoff.text} /></div>
    </article>;
  }
  return <article {...common} className="handoff" data-handoff="ticket" data-bot-state={task && botState(task)}>
    {head}
    <h3 className="handoff-title">{handoff.title}</h3>
    <section className="handoff-part"><h4 className="handoff-label">做什么</h4><Markdown text={handoff.goal} /></section>
    <section className="handoff-part"><h4 className="handoff-label">交什么</h4><Markdown text={handoff.deliverable} /></section>
    {handoff.acceptance.length > 0 && <details className="handoff-more" data-part="acceptance">
      <summary><span className="handoff-label">验收</span><span className="handoff-count">{handoff.acceptance.length}</span><Icon name="chevron" /></summary>
      <ul className="handoff-list">{handoff.acceptance.map((line, n) => <li key={n}>{line}</li>)}</ul>
    </details>}
    {handoff.context && <details className="handoff-more" data-part="context">
      <summary><span className="handoff-label">背景</span><Icon name="chevron" /></summary>
      <Markdown text={handoff.context} />
    </details>}
  </article>;
}

/** 元回话下面那一行：交给哪个 bot、哪件活、走到哪；点了切到它的对话、落在那张卡上。没有「补一句」，要说直接去它那条说。bot 归档了就只是一行字。 */
export function BotTaskLine({ task, bot, items, onOpen }: { task: TaskView; bot: TaskBot; items: InboxItem[]; onOpen: () => void }) {
  const status = statusOf(task, items);
  const inner = <><Avatar name={bot.name} size="m" /><span className="taskline-name">{bot.name}</span><span className="taskline-text">{task.title} · {status.text}</span></>;
  if (bot.archived) return <div className="taskline" data-tone={status.tone}>
    <div className="taskline-main" data-task-id={task.id} data-bot-state={botState(task)}>{inner}</div>
  </div>;
  return <div className="taskline" data-tone={status.tone}>
    <button type="button" className="taskline-main" aria-label={`${bot.name}：${task.title}，${status.text}`}
      data-task-id={task.id} data-bot-conv={bot.conv} data-bot-state={botState(task)} onClick={onOpen}>
      {inner}
      <Icon name="chevron" />
    </button>
  </div>;
}
