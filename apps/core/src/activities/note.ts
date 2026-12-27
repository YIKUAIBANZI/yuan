import type { Ledger } from '../ledger/db.ts';
import { signal } from '../feedback/index.ts';
import { turnEpisode } from '../episodes/episodes.ts';

/** 主人写的「哪里不对」：记成那一轮的 correct，一轮只留最后写的，空串是删掉。口味作业自己记的 correct 对象是消息号，不会撞上。 */
export function setNote(ledger: Ledger, turnId: string, note: string): void {
  ledger.db.transaction(() => {
    ledger.db.prepare("DELETE FROM feedback WHERE target_kind='reply' AND target_id=? AND signal='correct'").run(turnId);
    if (note) signal(ledger, { episodeId: turnEpisode(ledger, turnId), targetKind: 'reply', targetId: turnId, signal: 'correct', detail: note });
  })();
}

/** 复盘看过标过的了：看板从这一刻以后重新数。 */
export function markReviewed(ledger: Ledger, conv: string, at: string): void {
  ledger.db.prepare('INSERT INTO activity_reviews (conv,at) VALUES (?,?) ON CONFLICT(conv) DO UPDATE SET at=excluded.at').run(conv, at);
}
