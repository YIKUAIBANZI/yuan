import type { Ledger } from '../ledger/db.ts';
import { dataBlock } from '../agent/data.ts';
import { unansweredBots } from '../bots/store.ts';
import { unansweredFollows } from '../pulse/store.ts';
import { localDate } from '../scheduler/timing.ts';
import { addDays, askTarget, liveRecent, liveRecents, markAsked, recentLine, type Recent } from './store.ts';

const DAY = 86400000;
const week = 7 * DAY;
function mentionedToday(ledger: Ledger, timezone: string, now: Date): boolean {
  const last = ledger.db.prepare('SELECT max(last_mentioned_at) AS at FROM recents').get() as { at: string | null };
  return !!last.at && localDate(new Date(last.at), timezone) === localDate(now, timezone);
}

export function candidate(ledger: Ledger, timezone: string, now: Date) {
  const today = localDate(now, timezone);
  if (mentionedToday(ledger, timezone, now)) return;
  const blocked = ledger.db.prepare("SELECT 1 FROM waits WHERE status='open' AND (inbound_id IN (SELECT value FROM json_each(?)) OR title=?)");
  return liveRecents(ledger).filter(r => {
    if (r.kind !== 'todo' || r.paused || r.archived_at || r.mentions >= 2) return false;
    if (r.review_on && r.review_on > today) return false;
    if (r.last_mentioned_at && r.mentions && +now - Date.parse(r.last_mentioned_at) < week) return false;
    if (!r.review_on && (r.due_on ? r.due_on > today : +now - Date.parse(r.touched_at) < week)) return false;
    return !blocked.get(JSON.stringify(r.src_event_ids), r.goal ?? r.text);
  }).sort((a,b) => (a.due_on ?? '9999').localeCompare(b.due_on ?? '9999') || a.touched_at.localeCompare(b.touched_at))[0];
}

/** 晨晚合计一天只跟进一件：有截止的待办先问，再问刚过去的行程，最后才是没日期的待办。 */
function followUp(ledger: Ledger, timezone: string, now: Date): Recent | undefined {
  const todo = candidate(ledger, timezone, now);
  if (todo?.due_on || mentionedToday(ledger, timezone, now)) return todo;
  const past = askTarget(ledger, timezone, now);
  return past ? liveRecent(ledger, past) : todo;
}

// 最近一份报告交给元的那件。回复发出时照它记，不重挑：写回复这会儿主人可能改过近期的事，重挑会挑到没问过的另一件。
const shown = new WeakMap<Ledger, string | undefined>();

export function reportBlock(ledger: Ledger, timezone: string, now: Date, report: 'morning' | 'evening') {
  const [day, label] = report === 'morning' ? [localDate(now, timezone), '今天'] : [addDays(localDate(now, timezone), 1), '明天'];
  const agenda = liveRecents(ledger).filter(r => r.kind === 'context' && r.on_date && r.on_date <= day && (r.end_date ?? r.on_date) >= day)
    .sort((a, b) => (a.at_time ?? '').localeCompare(b.at_time ?? ''));
  const row = followUp(ledger, timezone, now);
  shown.set(ledger, row?.id);
  const bots = report === 'morning' ? unansweredBots(ledger.db, new Date(+now - DAY)) : [];
  const follows = report === 'morning' ? unansweredFollows(ledger.db, new Date(+now - DAY)) : [];
  return [
    agenda.length ? `${label}的行程（每件都提一句，不追问）：\n${dataBlock('agenda', agenda.map(recentLine).join('\n'))}` : `${label}没有记着的行程。`,
    !row ? '没有可主动跟进的事。' : row.kind === 'todo'
      ? `可跟进的事（只问这一件，写清是哪件，有同一阻塞只问缺的那句）：\n${dataBlock('todo', JSON.stringify({ goal: row.goal ?? row.text, due: row.due_on }))}`
      : `可跟进的事（刚过去的行程，只问这一件，一句问怎么样了）：\n${dataBlock('past', recentLine(row))}`,
    ...bots.length ? [`新到岗、主人还没搭理的专岗（合成一句提一下，说它在自己的对话里试做了一件）：\n${dataBlock('bots', bots.join('、'))}`] : [],
    ...follows.length ? [`过去一天回头看说了话、主人还没回的专岗（合成一句提一下，说它在自己的对话里等他）：\n${dataBlock('follows', follows.map((f) => `${f.name}：${f.title}`).join('\n'))}`] : [],
  ].join('\n');
}

/** 回复发出就算问过。交给元的只有这一件，不比对文字：它换个说法就漏计，会天天问。 */
export function recordMention(ledger: Ledger, now: Date) {
  const id = shown.get(ledger);
  if (!id) return;
  ledger.db.prepare('UPDATE recents SET last_mentioned_at=?,mentions=mentions+1 WHERE id=?').run(now.toISOString(), id);
  if (liveRecent(ledger, id)?.kind === 'context') markAsked(ledger, id, now);
}
