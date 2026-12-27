import { lookup } from 'node:dns/promises';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { logFailure } from '../log.ts';
import { learn } from '../dream/learned.ts';
import { dueJobs, runDream } from '../dream/run.ts';
import { doneOn, retryAt } from '../dream/runs.ts';
import type { DreamJob, DreamJobFn } from '../dream/types.ts';
import { skillsJob } from '../agent/skill-growth.ts';
import { improveJob } from '../rsi/index.ts';
import { tasteJob } from '../taste/job.ts';
import { isBanzSaid, readArchiveLines, zonedTimestamp } from './archive.ts';
import { consolidate, recoverConsolidation } from './consolidate.ts';
import { memoryBaseUrl } from './llm.ts';
import { monthFull } from '../metrics/month.ts';
import { nextNoteTicket, noteRepo } from './repo-notes.ts';
import type { MemoryModelOptions } from './llm.ts';
import type { MemoryWriter } from './writer.ts';

export function shouldConsolidate(input: { now: Date; lastEventAt: Date | null; todayRunsOk: number; hasNew: boolean; online: boolean; idleMin: number; dailyMax: number; manual?: boolean }): { run: boolean; reason: string } {
  if (input.dailyMax <= 0 || input.todayRunsOk >= input.dailyMax) return { run: false, reason: 'daily_limit' };
  if (!input.hasNew) return { run: false, reason: 'no_new' };
  if (!input.manual && (!input.lastEventAt || !Number.isFinite(input.lastEventAt.getTime()) || input.now.getTime() - input.lastEventAt.getTime() < input.idleMin * 60_000)) return { run: false, reason: 'active' };
  if (!input.online) return { run: false, reason: 'offline' };
  return { run: true, reason: 'ready' };
}
async function providerOnline(config: Config, signal: AbortSignal): Promise<boolean> {
  const url = await memoryBaseUrl(config);
  // 首选是订阅 CLI：交给它自己连，备用 API 的地址不决定它是否能跑。
  if (url === null) return !signal.aborted;
  if (!url || signal.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([lookup(new URL(url).hostname).then(() => true, () => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 5000); timer.unref(); })]);
  } catch { return false; } finally { clearTimeout(timer); }
}
const consolidateJob: DreamJobFn = async (ctx) => {
  const r = await consolidate({ ...ctx, variant: 'purpose' });
  const { add, update, supersede } = r.actions; const changes = add + update + supersede;
  const line = [['新记', add], ['改', update], ['换掉', supersede]].filter(([, n]) => n).map(([w, n]) => `${w} ${n} 条`).join('、');
  if (r.status === 'ok' && r.commit && changes) learn(ctx.ledger, { kind: 'memory_consolidated', artifact: `memory:${r.commit}`, line: `整理了记忆：${line}`, action: 'undo', at: ctx.now().toISOString() });
  return { status: r.status === 'ok' && !changes ? 'noop' : r.status, changes, lines: changes ? [line] : [] };
};
// noteRepo 不回结果：跑前有票、跑后那张票记上了 noted_at，才算做了一件。
const repoNotesJob: DreamJobFn = async (ctx) => {
  const ticket = nextNoteTicket(ctx.ledger);
  if (!ticket) return { status: 'noop', changes: 0, lines: [] };
  await noteRepo(ctx);
  const noted = ctx.ledger.db.prepare('SELECT noted_at FROM tickets WHERE id=?').get(ticket.id) as { noted_at: string | null };
  return noted.noted_at ? { status: 'ok', changes: 1, lines: [ticket.title] } : { status: 'noop', changes: 0, lines: [] };
};
/** 夜里消化的几件事。加一件就在这里加一行。 */
export const dreamJobs: Partial<Record<DreamJob, DreamJobFn>> = { consolidate: consolidateJob, taste: tasteJob, skills: skillsJob, improve: improveJob, repo_notes: repoNotesJob };

export type ConsolidationRequest = { status: 'started' | 'running' | 'blocked'; reason: string; text: string };
const blocked = (reason: string): ConsolidationRequest => ({ status: 'blocked', reason, text: ({ daily_limit: '今天整理次数到上限了。', no_new: '没有新内容要整理。', offline: '当前离线，暂时无法整理。', month_limit: '这个月花到你设的上限了，先不整理。', stopped: '记忆车道已停止，暂时无法整理。' } as Record<string, string>)[reason] ?? '暂时无法开始整理。' });
export function startLane(options: MemoryModelOptions & { dataDir: string; ledger: Ledger; writer: MemoryWriter; intervalMs?: number; now?: () => Date; online?: () => Promise<boolean>; jobs?: Partial<Record<DreamJob, DreamJobFn>>; botsChanged?: () => void }): { stop: () => Promise<void>; tick: () => Promise<void>; consolidateNow: () => Promise<ConsolidationRequest> } {
  const { dataDir, config, ledger, writer } = options; const now = options.now ?? (() => new Date());
  const stopping = new AbortController(); let running: Promise<void> | undefined;
  // 手动与定时共用 running；手动结果在检查门槛后返回，不等待模型/提交完成。
  const start = (manual: boolean, accepted?: (result: ConsolidationRequest) => void): Promise<void> => {
    running = (async () => {
      // 先补提交与账本的窗口，再数当天成功次数，避免崩溃后多跑一次。
      writer.commitHumanEdits(); recoverConsolidation({ writer, config, ledger, now });
      const all = readArchiveLines(dataDir, config.agent.device_id);
      const timezone = config.timezone; const day = zonedTimestamp(now(), timezone).slice(0, 10);
      const count = (ledger.db.prepare("SELECT COUNT(*) AS n FROM consolidation_runs WHERE device_id=? AND day=? AND status='ok'").get(config.agent.device_id, day) as { n: number }).n;
      const seq = (ledger.db.prepare('SELECT last_consolidated_seq AS seq FROM memory_progress WHERE device_id=?').get(config.agent.device_id) as { seq: number } | undefined)?.seq ?? 0;
      const hasNew = all.some(e => e.device_seq > seq && (e.type === 'user_message' || e.type === 'assistant_message'));
      // 先处理不依赖网络的门槛，空流水也给出 no_new，而非无结果返回。
      const input = { now: now(), lastEventAt: new Date(all.at(-1)?.occurred_at ?? ''), todayRunsOk: count, hasNew, idleMin: config.memory.consolidate_idle_min, dailyMax: config.memory.consolidate_daily_max, manual };
      const precheck = shouldConsolidate({ ...input, online: true });
      if (manual && !precheck.run) { accepted?.(blocked(precheck.reason)); return; }
      if (!all.length) return;
      const online = await (options.online?.() ?? providerOnline(config, stopping.signal));
      if (stopping.signal.aborted) { accepted?.(blocked('stopped')); return; }
      const decision = shouldConsolidate({ ...input, online });
      if (manual) accepted?.(decision.run ? { status: 'started', reason: 'ready', text: '已开始整理，完成后会写入记忆。' }
        : blocked(decision.reason === 'offline' && monthFull(ledger, config, now()) !== null ? 'month_limit' : decision.reason));
      if (!online) return;
      const idle = now().getTime() - input.lastEventAt.getTime() >= config.memory.consolidate_idle_min * 60_000;
      const jobs: DreamJob[] = manual ? (decision.run ? ['consolidate'] : []) : dueJobs({ consolidate: decision.run, idle, online, doneToday: doneOn(ledger, day) })
        .filter((job) => (job !== 'consolidate' && job !== 'repo_notes') || (retryAt(ledger, job) ?? 0) <= now().getTime());
      if (!jobs.length) return;
      // 开跑之后主人又说了话（定时任务发的不算），剩下的留到下次闲下来。
      const startSeq = all.at(-1)?.device_seq ?? 0;
      const interrupted = () => stopping.signal.aborted || readArchiveLines(dataDir, config.agent.device_id)
        .some(e => e.device_seq > startSeq && isBanzSaid(e) && !e.channel?.startsWith('schedule:'));
      await runDream(jobs, { ...options, now, signal: stopping.signal }, options.jobs ?? dreamJobs, { day, interrupted });
    })().catch((error: unknown) => { accepted?.(blocked(stopping.signal.aborted ? 'stopped' : 'failed')); if (!stopping.signal.aborted) logFailure(dataDir, config.timezone, 'memory_lane_failed', error); }).finally(() => { running = undefined; });
    return running;
  };
  const tick = (): Promise<void> => stopping.signal.aborted ? Promise.resolve() : running ?? start(false);
  const consolidateNow = (): Promise<ConsolidationRequest> => {
    if (stopping.signal.aborted) return Promise.resolve(blocked('stopped'));
    if (running) return Promise.resolve({ status: 'running', reason: 'running', text: '正在整理。' });
    return new Promise(resolve => { void start(true, resolve); });
  };
  const timer = setInterval(() => { void tick(); }, options.intervalMs ?? 60_000); timer.unref();
  return { tick, consolidateNow, stop: async () => { stopping.abort(); clearInterval(timer); await running; } };
}
