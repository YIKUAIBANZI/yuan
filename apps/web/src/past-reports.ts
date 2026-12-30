import type { InboxItem, TaskView } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import type { ChatMessage, LocalMessage } from './chat-state.ts';
import { ownWords } from './quote-body.ts';
import { clockTime, formatThreadTime } from './thread-state.ts';

// 任务没结束时的中途汇报：还作数的画成气泡，事情过去了的折成一行。

type Said = Pick<ChatMessage, 'event_id' | 'report_about'>;
type Ticket = Pick<TaskView, 'id' | 'ticket_status'>;
const unended = (tasks: readonly Ticket[]) => new Set(tasks.filter(t => t.ticket_status !== 'ended').map(t => t.id));

/**
 * 还作数的几句，一句说到几张票时有一项作数就留：
 * 做完一步，票没结束、而且是说到它的最后一句；在等主人，票此刻在任务面板「待处理」那组（pending）、而且是最后一句；
 * 工人先做了再说一声的，留到票结束，不算进「最后一句」，也不被后面的顶掉。票不在手上的不算。
 */
export function liveReports(messages: readonly Said[], tasks: readonly Ticket[], pending: readonly Pick<TaskView, 'id'>[]): Set<string> {
  const last = new Map(messages.flatMap(m => (m.report_about ?? []).filter(a => a.kind !== 'choice').map(a => [a.id, m.event_id] as const)));
  const going = unended(tasks);
  const waiting = new Set(pending.map(t => t.id));
  return new Set(messages.filter(m => m.report_about?.some(({ id, kind }) =>
    kind === 'choice' ? going.has(id) : last.get(id) === m.event_id && (kind === 'waiting' ? waiting : going).has(id))).map(m => m.event_id));
}

/** 工人先做了再说一声的那几句，各还剩哪几处改法能点：票没结束才有；点过的那处拿掉，主人自己打字回了这一句就都收（正在发的也算）。 */
export function openChoices(messages: readonly (Said & Pick<ChatMessage, 'text' | 'reply_to'>)[], tasks: readonly Ticket[], sending: readonly Pick<LocalMessage, 'text' | 'replyTo'>[]): Map<string, string[]> {
  const going = unended(tasks);
  const replies = [...messages.map(m => ({ to: m.reply_to, text: m.text })), ...sending.map(o => ({ to: o.replyTo, text: o.text }))];
  return new Map(messages.filter(m => m.report_about?.some(a => a.kind === 'choice' && going.has(a.id))).map(m => {
    const { options } = choices(m.text);
    const said = replies.filter(r => r.to === m.event_id).map(r => ownWords(r.text));
    return [m.event_id, said.every(s => options.includes(s)) ? options.filter(o => !said.includes(o)) : []];
  }));
}

/**
 * 输入框上方开着的卡（card）和这句说的是同一问：卡在问，这句只说它那张票，提问比这句早。
 * cards 是那张票上等主人的全部：还有别的在等时，这句说的可能是那一件，不算。
 */
export function sameAsk(m: Pick<ChatMessage, 'report_about' | 'occurred_at'>, card: InboxItem | undefined, cards: readonly InboxItem[]): boolean {
  const about = m.report_about?.length === 1 ? m.report_about[0] : undefined;
  if (card?.kind !== 'question' || card.quota || !m.occurred_at || about?.kind !== 'waiting' || about.id !== card.context?.ticket_id) return false;
  // 消息的时间只到秒。
  return cards.every(c => c.id === card.id) && Math.floor(Date.parse(card.created_at) / 1000) <= Date.parse(m.occurred_at) / 1000;
}

/** 过去了的按挨着的分组，键是每组第一句的 event_id。lead、tail：这句上面、下面有没有画着别的东西，有就从那里断开。 */
export function pastRuns<M extends Said>(messages: readonly M[], live: ReadonlySet<string>, lead: (m: M) => boolean, tail: (m: M) => boolean): Map<string, M[]> {
  const runs = new Map<string, M[]>();
  let run: M[] | null = null;
  for (const m of messages) {
    if (!m.report_about || live.has(m.event_id)) { run = null; continue; }
    if (run && !lead(m)) run.push(m);
    else runs.set(m.event_id, run = [m]);
    if (tail(m)) run = null;
  }
  return runs;
}

/** 那行字：都说同一张票就带票名，涉及几张（或票不在手上）只说条数。名字和条数分开给：窄了只缩名字。 */
export function runLabel(run: readonly Pick<ChatMessage, 'report_about'>[], tasks: readonly Pick<TaskView, 'id' | 'title'>[]): { title: string | null; count: string } {
  const about = new Set(run.flatMap(m => m.report_about?.map(a => a.id) ?? []));
  const title = about.size === 1 ? tasks.find(t => about.has(t.id))?.title ?? null : null;
  return { title, count: title === null ? `${run.length} 条任务进展` : `${run.length} 条进展` };
}

/** 展开后每句的时间：和第一句同一天只写几点几分，跨了天的带上哪天。 */
export function runTime(at: string, first: string, now = new Date()): string {
  return new Date(at).toDateString() === new Date(first).toDateString() ? clockTime(at) : formatThreadTime(at, now);
}
