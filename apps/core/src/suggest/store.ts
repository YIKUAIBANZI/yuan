import { randomBytes } from 'node:crypto';
import type { SuggestionView } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';

// 推荐只在任务面板上：不发消息、不进归档。一批最多三条，新一批整批顶掉旧的。

const DAY = 86_400_000;

export function liveSuggestions(ledger: Ledger): SuggestionView[] {
  return ledger.db.prepare("SELECT id,title,why,ask FROM suggestions WHERE status='live' ORDER BY position").all() as SuggestionView[];
}

export function replaceSuggestions(ledger: Ledger, items: readonly Omit<SuggestionView, 'id'>[], now: Date): void {
  const at = now.toISOString();
  const insert = ledger.db.prepare("INSERT INTO suggestions (id,title,why,ask,position,status,created_at) VALUES (?,?,?,?,?,'live',?)");
  ledger.db.transaction(() => {
    ledger.db.prepare("UPDATE suggestions SET status='stale',closed_at=? WHERE status='live'").run(at);
    items.forEach((s, i) => insert.run(`sg-${randomBytes(4).toString('hex')}`, s.title, s.why, s.ask, i, at));
  })();
}

export function closeSuggestion(ledger: Ledger, id: string, how: 'taken' | 'dropped', now: Date): boolean {
  return ledger.db.prepare("UPDATE suggestions SET status=?,closed_at=? WHERE id=? AND status='live'").run(how, now.toISOString(), id).changes > 0;
}

/** 近 30 天点过去做的和点了「不要了」的，下一批不再提。 */
export function closedTitles(ledger: Ledger, now: Date): { taken: string[]; dropped: string[] } {
  const rows = ledger.db.prepare("SELECT title,status FROM suggestions WHERE status IN ('taken','dropped') AND closed_at>=? ORDER BY closed_at DESC")
    .all(new Date(now.getTime() - 30 * DAY).toISOString()) as { title: string; status: 'taken' | 'dropped' }[];
  return { taken: rows.filter((r) => r.status === 'taken').map((r) => r.title), dropped: rows.filter((r) => r.status === 'dropped').map((r) => r.title) };
}

/** 上一批是什么时候想的；core 重启后靠它接上节奏。 */
export function lastSuggestedAt(ledger: Ledger): string | null {
  return (ledger.db.prepare('SELECT MAX(created_at) AS at FROM suggestions').get() as { at: string | null }).at;
}
