import { logMemory } from '../log.ts';
import { saveRun } from './runs.ts';
import { DREAM_ORDER, type DreamContext, type DreamJob, type DreamJobFn, type DreamReport, type DreamResult } from './types.ts';

/** 这一拍该跑哪几件。现在每件都要调模型，所以不闲或离线就一件不跑。 */
export function dueJobs(s: { consolidate: boolean; idle: boolean; online: boolean; doneToday: DreamJob[] }): DreamJob[] {
  if (!s.idle || !s.online) return [];
  // repo_notes 一拍处理一张票，没票自己 noop；其余一天一次。
  return DREAM_ORDER.filter((job) => job === 'consolidate' ? s.consolidate : job === 'repo_notes' || !s.doneToday.includes(job));
}

/** 按固定顺序一件一件跑。主人来消息不打断正在跑的那一步，只让剩下的推迟到下一次闲下来。 */
export async function runDream(jobs: DreamJob[], ctx: DreamContext, registry: Partial<Record<DreamJob, DreamJobFn>>, opts: { day: string; interrupted: () => boolean }): Promise<DreamReport[]> {
  const reports: DreamReport[] = [];
  for (const job of DREAM_ORDER) {
    const fn = registry[job];
    if (!fn || !jobs.includes(job)) continue;
    if (reports.length && opts.interrupted()) break;
    const startedAt = ctx.now().toISOString();
    let result: DreamResult;
    try { result = await fn(ctx); }
    catch (error) {
      // 停机时被掐断的不算这一天跑过，重启后还能再跑。
      if (ctx.signal.aborted) break;
      logMemory(ctx.dataDir, ctx.config.timezone, { type: 'dream_job_failed', job, error: String(error) }, ctx.now());
      result = { status: 'failed', changes: 0, lines: [] };
    }
    // 整理自己记 consolidation_runs；repo_notes 每拍都跑，没票的那几拍不留行。
    if (job !== 'consolidate' && !(job === 'repo_notes' && result.status === 'noop'))
      saveRun(ctx.ledger, { job, day: opts.day, startedAt, endedAt: ctx.now().toISOString(), result });
    reports.push({ job, status: result.status, changes: result.changes, lines: result.lines });
  }
  return reports;
}
