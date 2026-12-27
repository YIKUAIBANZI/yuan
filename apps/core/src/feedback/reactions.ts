// 主人点在某一句上的表情（B20）。👍 / 👎 是评价，按轮记在 feedback；别的按那一句记在 reactions。
// 点表情不起新的一轮：这条对话下一轮开始时并进现场告诉元。
import { REACTION_RATING, type ArchiveEvent, type AssistantMessage, type Rating } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { recordAttention, turnEpisode } from '../episodes/episodes.ts';
import { rate, rating } from './index.ts';

const RATING_EMOJI = Object.fromEntries(Object.entries(REACTION_RATING).map(([emoji, r]) => [r, emoji])) as Record<Rating, string>;
const RATINGS = Object.keys(REACTION_RATING);
// 告诉元时引那句话的开头，够他认出是哪句。
const QUOTE_CHARS = 20;

/** 这一句上的全部表情：这一轮的评价在前，别的按点的先后。 */
export function reactionsOf(ledger: Ledger, m: AssistantMessage): string[] {
  const r = rating(ledger, 'reply', m.turn_id);
  const rest = ledger.db.prepare('SELECT emoji FROM reactions WHERE event_id=? ORDER BY at, rowid').pluck().all(m.event_id) as string[];
  return [...(r ? [RATING_EMOJI[r]] : []), ...rest.filter((e) => !RATINGS.includes(e))];
}

/** 点上或收回一个表情。评价的对象（那一轮）不在账本里回 false。 */
export function react(ledger: Ledger, m: AssistantMessage, emoji: string, on: boolean, at = new Date().toISOString()): boolean {
  const value = REACTION_RATING[emoji];
  if (value !== undefined) {
    const now = rating(ledger, 'reply', m.turn_id);
    if (on ? now === value : now !== value) return true;
    if (!rate(ledger, 'reply', m.turn_id, on ? value : null)) return false;
    // 评价本身在 feedback；这里只留一行「还没告诉元」的记号，两个只留一个。收回的连记号一起删，不告诉。
    ledger.db.prepare(`DELETE FROM reactions WHERE event_id=? AND emoji IN (${RATINGS.map(() => '?').join(',')})`).run(m.event_id, ...RATINGS);
    if (on) ledger.db.prepare('INSERT INTO reactions (event_id,emoji,conv,at) VALUES (?,?,?,?)').run(m.event_id, emoji, m.conv ?? null, at);
    return true;
  }
  if (on) ledger.db.prepare('INSERT OR IGNORE INTO reactions (event_id,emoji,conv,at) VALUES (?,?,?,?)').run(m.event_id, emoji, m.conv ?? null, at);
  else ledger.db.prepare('DELETE FROM reactions WHERE event_id=? AND emoji=?').run(m.event_id, emoji);
  recordAttention(ledger, { episodeId: turnEpisode(ledger, m.turn_id), kind: 'confirm', units: 1, via: 'web', ref: m.event_id, at });
  return true;
}

/** 这条对话里主人点了、还没告诉元的表情，一行一条，同时记成已告诉。那句的字现查流水；查不到（被 forget 了）就不提。 */
export function tellReactions(ledger: Ledger, conv: string | undefined, events: () => ArchiveEvent[], at: string): string[] {
  const rows = ledger.db.prepare('SELECT rowid AS id,event_id,emoji FROM reactions WHERE conv IS ? AND told_at IS NULL ORDER BY at, rowid').all(conv ?? null) as { id: number; event_id: string; emoji: string }[];
  if (!rows.length) return [];
  const said = new Map(events().flatMap((e): [string, AssistantMessage][] => e.type === 'assistant_message' ? [[e.event_id, e]] : []));
  const mark = ledger.db.prepare('UPDATE reactions SET told_at=? WHERE rowid=?');
  for (const r of rows) mark.run(at, r.id);
  return rows.flatMap((r) => {
    const m = said.get(r.event_id);
    // 评价后来经旧接口改过的，以 feedback 为准。
    if (!m || (RATINGS.includes(r.emoji) && RATING_EMOJI[rating(ledger, 'reply', m.turn_id) as Rating] !== r.emoji)) return [];
    const text = m.text.replace(/\s+/g, ' ').trim();
    const head = [...text].length > QUOTE_CHARS ? `${[...text].slice(0, QUOTE_CHARS).join('')}…` : text;
    return [`主人在你那句「${head}」上点了 ${r.emoji}`];
  });
}
