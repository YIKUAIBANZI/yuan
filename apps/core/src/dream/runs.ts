import { randomUUID } from 'node:crypto';
import type { Ledger } from '../ledger/db.ts';
import type { DreamJob, DreamResult } from './types.ts';

export type DreamRun = { id: string; job: DreamJob; day: string; started_at: string; ended_at: string | null; status: DreamResult['status']; changes: number; to_seq: number | null };

export function saveRun(ledger: Ledger, run: { job: DreamJob; day: string; startedAt: string; endedAt: string; result: DreamResult }): void {
  ledger.db.transaction(() => {
    if (run.result.toSeq !== undefined) dropProgress(ledger, run.job);
    ledger.db.prepare('INSERT INTO dream_runs (id,job,day,started_at,ended_at,status,changes,to_seq,report) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), run.job, run.day, run.startedAt, run.endedAt, run.result.status, run.result.changes, run.result.toSeq ?? null, JSON.stringify(run.result.lines));
  })();
}

const dropProgress = (ledger: Ledger, job: DreamJob) => ledger.db.prepare('DELETE FROM dream_runs WHERE job=? AND ended_at IS NULL').run(job);

/** 还没跑完、先记下看到哪：和这一批的改动放同一个事务，断在半路重来时不会把同一批再写一遍。跑完由 saveRun 收走。 */
export function saveProgress(ledger: Ledger, run: { job: DreamJob; day: string; startedAt: string; toSeq: number }): void {
  dropProgress(ledger, run.job);
  ledger.db.prepare("INSERT INTO dream_runs (id,job,day,started_at,status,to_seq) VALUES (?,?,?,?,'failed',?)").run(randomUUID(), run.job, run.day, run.startedAt, run.toSeq);
}

/** 看到哪了，没跑完的那次记下的也算。 */
export function lastSeen(ledger: Ledger, job: DreamJob): { to_seq: number; started_at: string } | undefined {
  return ledger.db.prepare('SELECT to_seq,started_at FROM dream_runs WHERE job=? AND to_seq IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1').get(job) as { to_seq: number; started_at: string } | undefined;
}

/** 最近一次跑完的（ok 或 noop）；失败的不算，下次从原处重来。 */
export function lastRun(ledger: Ledger, job: DreamJob): DreamRun | undefined {
  return ledger.db.prepare("SELECT id,job,day,started_at,ended_at,status,changes,to_seq FROM dream_runs WHERE job=? AND status IN ('ok','noop') ORDER BY started_at DESC, rowid DESC LIMIT 1").get(job) as DreamRun | undefined;
}

// 每分钟一拍：模型全都不通时不能每拍重来（12-26 凌晨整理连着白试 180 次）。
const RETRY_MIN = [5, 15, 30, 60];
/** 连着失败的这件事最早什么时候再试；上次成了或没跑过给 null。重启也算得出来。 */
export function retryAt(ledger: Ledger, job: 'consolidate' | 'repo_notes'): number | null {
  const rows = (job === 'consolidate'
    ? ledger.db.prepare('SELECT status, started_at FROM consolidation_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(RETRY_MIN.length)
    : ledger.db.prepare('SELECT status, started_at FROM dream_runs WHERE job=? ORDER BY started_at DESC, rowid DESC LIMIT ?').all(job, RETRY_MIN.length)) as { status: string; started_at: string }[];
  const ok = rows.findIndex((r) => r.status !== 'failed');
  const failed = ok < 0 ? rows.length : ok;
  return failed ? Date.parse((rows[0] as { started_at: string }).started_at) + (RETRY_MIN[failed - 1] as number) * 60_000 : null;
}

/** 这一天已经跑过的任务。失败的也算：一天只试一次，不然每一拍都重调模型；跑到一半被打断的不算，当天接着跑。 */
export function doneOn(ledger: Ledger, day: string): DreamJob[] {
  return (ledger.db.prepare('SELECT DISTINCT job FROM dream_runs WHERE day=? AND ended_at IS NOT NULL').all(day) as { job: DreamJob }[]).map((r) => r.job);
}
