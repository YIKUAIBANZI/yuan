import type { Assignment } from '@yuan/shared';
import { branchTip } from '../worktree.ts';
import { readGitTrace, type GitTouched } from '../git-trace.ts';
import { snapshotRefs, type RefsSnapshot } from '../refs-snapshot.ts';
import { ticketTmpPath } from '../sandbox.ts';
import type { RunnerState } from './state.ts';

/** 这一轮工人动过哪些 ref：停下以后从它的 git 记录里读一次，记进账本；读不到就不记，那一轮按查不出算。 */
export function touchedBy(run: RunnerState, a: Assignment, repo: string): void {
  const db = run.options.ledger.db;
  if (!['completed', 'failed', 'stopped', 'unknown'].includes(a.status) || db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='refs_touched'").get(a.id)) return;
  const saved = db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='refs_snapshot'").get(a.id) as { payload: string } | undefined;
  if (!saved) return;
  try {
    const touched = readGitTrace(ticketTmpPath(a.ticket_id), a.id, repo, JSON.parse(saved.payload) as RefsSnapshot, snapshotRefs(repo));
    if (touched) run.event(a.id, 'refs_touched', touched);
  } catch (error) { run.note('worker_git_trace_failed', error, { assignment_id: a.id }); }
}
/** 上一轮没走到对账（崩溃、补话打断、暂停）就停了的：开新一轮会清掉记录，先读走。 */
export function touchedBefore(run: RunnerState, ticketId: string, next: string, repo: string): void {
  const last = run.options.ledger.db.prepare('SELECT * FROM assignments WHERE ticket_id=? AND rowid<(SELECT rowid FROM assignments WHERE id=?) ORDER BY rowid DESC LIMIT 1').get(ticketId, next) as Assignment | undefined;
  if (last) touchedBy(run, last, repo);
}
/**
 * 从同一条基线起的几轮里，工人动过什么：ever 是全部，fresh 只算上次为这个停下以后的（主人看过、让它接着做的不再停）。
 * 有一轮没留下记录，或者本单分支有新提交、记录里却没有（工人的 git 没往这里记），返回 null：查不出是谁动的。
 */
export function sameBaseline(run: RunnerState, a: Assignment, baseline: string, own: string, repo: string): { ever: Set<string>; fresh: Set<string> } | null {
  const db = run.options.ledger.db;
  const rows = db.prepare(`SELECT (SELECT payload FROM worker_events WHERE assignment_id=x.id AND kind='refs_touched') AS touched,
      x.rowid>COALESCE((SELECT max(y.rowid) FROM assignments y JOIN worker_events d ON d.assignment_id=y.id AND d.kind='refs_drift' WHERE y.ticket_id=x.ticket_id AND y.id<>?),0) AS fresh
    FROM assignments x JOIN worker_events w ON w.assignment_id=x.id AND w.kind='refs_snapshot' AND w.payload=? WHERE x.ticket_id=? AND x.rowid<=(SELECT rowid FROM assignments WHERE id=?)`).all(a.id, baseline, a.ticket_id, a.id) as { touched: string | null; fresh: number }[];
  if (rows.some((row) => row.fresh && row.touched === null)) return null;
  const names = (list: typeof rows) => new Set(list.flatMap((row) => { const t = row.touched === null ? null : JSON.parse(row.touched) as GitTouched; return t ? [...t.refs, ...t.worktrees] : []; }));
  const ever = names(rows);
  const moved = (JSON.parse(baseline) as RefsSnapshot).refs[own] !== (branchTip(repo, own.slice('refs/heads/'.length)) ?? undefined);
  if (moved && !ever.has(own) && rows.every((row) => row.touched !== null)) return null;
  return { ever, fresh: names(rows.filter((row) => row.fresh)) };
}
