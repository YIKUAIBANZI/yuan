// 工人此刻能不能派、用哪个模型：看板和元挑工人看的是同一份。
import type { WorkerQuota, WorkerView } from '@yuan/shared';
import type { ApiModel } from '../agent/brain/api-models.ts';
import { agentDirs, agentOf, scanAgents } from '../agent/brain/catalog.ts';
import type { Ledger } from '../ledger/db.ts';
import { latestQuotas, type QuotaSample } from '../metrics/quota-latest.ts';
import { codexLoggedIn } from './codex.ts';
import { resolveExecutable } from './env.ts';
import { quotaUntil, quotaWindowMins } from './quota.ts';
import { brainOf } from './models.ts';
import type { Worker, WorkersRegistry } from './registry.ts';

export type WorkerContext = { ledger: Ledger; env: NodeJS.ProcessEnv; apiModels: () => ApiModel[];
  /** 这个月走 API 的钱到没到上限（metrics/month.ts）：到了是那个数，自带工人先不派。 */
  monthFull?: () => number | null };

export const FAMILY = { 'claude-agent-acp': 'Claude Code', 'codex-acp': 'Codex', 'yuan-agent': '子 agent' } as const;
// 模型页接上的第三方 agent 用目录里的名字。
export const familyOf = (w: Worker): string => w.adapter === 'acp' ? agentOf(w.agent as string)?.label ?? String(w.agent) : FAMILY[w.adapter];
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * 撞限额之后的读数能不能证明额度回来了。samples 是这一家还在周期里的各窗口最新读数。
 * 任何一个窗口是 0% 都不算：分不清工人用的是哪组模型，宁可晚放，不拿别组的余量放行。
 * 撞的那个窗口要有之后的新读数；原话没说是哪个窗口，就每个窗口都要。旧读数不当有额度。
 */
function quotaBack(samples: QuotaSample[], quota: WorkerQuota, at: Date): boolean {
  if (samples.some((s) => s.used_pct >= 100)) return false;
  const mins = quotaWindowMins(quota);
  const hit = mins === null ? samples : samples.filter((s) => s.window_mins === mins);
  return hit.length > 0 && hit.every((s) => Date.parse(s.at) > at.getTime());
}

// 每个工人只看最近一次额度事件；它给的恢复时间还没到，这个工人就算挡住。
// 提前放开有两种：之后新开的一轮正常做完了，或之后读到的额度回来了。事件本身留着不删。
export function blockedWorkers(ledger: Ledger, workers: WorkersRegistry['workers'], now: Date): Map<string, Date> {
  const rows = ledger.db.prepare("SELECT a.worker, e.payload, e.at FROM worker_events e JOIN assignments a ON a.id = e.assignment_id WHERE e.kind = 'worker_quota' ORDER BY e.id").all() as { worker: string; payload: string; at: string }[];
  const blocked = new Map<string, Date>();
  // 被补充打断的那一轮也记成 completed，不算做完。
  const worked = ledger.db.prepare(`SELECT 1 FROM assignments a WHERE a.worker = ? AND a.status = 'completed' AND a.cancel_kind IS NULL AND a.started_at > ?
    AND NOT EXISTS (SELECT 1 FROM worker_events e WHERE e.assignment_id = a.id AND e.kind = 'worker_quota') LIMIT 1`);
  let samples: QuotaSample[] | undefined;
  for (const [worker, r] of new Map(rows.map((r) => [r.worker, r]))) {
    const quota = JSON.parse(r.payload) as WorkerQuota; const at = new Date(r.at);
    const until = quotaUntil(quota, at);
    if (until <= now || worked.get(worker, r.at)) continue;
    const family = workers[worker] && brainOf(workers[worker]);
    if (family !== undefined) {
      samples ??= latestQuotas(ledger, (name) => workers[name] && brainOf(workers[name]), now);
      if (quotaBack(samples.filter((s) => s.family === family), quota, at)) continue;
    }
    blocked.set(worker, until);
  }
  return blocked;
}

// 命令行工人开工用的模型和档位，和大脑共用模型页给这家挑的默认。
// 模型：派工点名的 > 模型页默认 > 不点名（跟账号默认）。
// 档位：派工点名的 > 模型页默认档位（只在派工没点名模型时带上，换了模型那一档可能没有）。
export function workerPick(ledger: Ledger, w: Worker, named: { model?: string; effort?: string } = {}): { model: string | null; effort: string | null } {
  const brain = brainOf(w);
  const row = brain ? ledger.db.prepare('SELECT model, effort FROM brain_picks WHERE brain = ?').get(brain) as { model: string; effort: string | null } | undefined : undefined;
  // 大脑的 default（Claude）和空串（不报模型的 agent）都是「它自己的默认」，等于没挑。
  const page = row && row.model !== 'default' && row.model !== '' ? row : undefined;
  const model = named.model ?? page?.model ?? null;
  const effort = named.effort ?? (named.model === undefined && page ? page.effort : null);
  return { model, effort };
}
export const cliModel = (ledger: Ledger, w: Worker): string | null => workerPick(ledger, w).model;

// 按哪家、什么模型给一句「擅长什么」：元挑工人就看这句。
export function defaultNote(adapter: Worker['adapter'], model: string | null, family = ''): string {
  if (adapter === 'acp') return `${family}，用它自己配的模型和工具`;
  if (adapter === 'codex-acp') return '写代码，和 Claude 互相复核';
  if (adapter === 'yuan-agent') return '便宜的小活，用按量付费的模型';
  if (/opus/i.test(model ?? '')) return '难的、要多步推理和权衡的活';
  if (/haiku/i.test(model ?? '')) return '简单、机械、量大的活';
  return '一般的写代码、改代码、写文档';
}

export function runningCounts(ledger: Ledger): Map<string, number> {
  const rows = ledger.db.prepare("SELECT worker, COUNT(*) AS n FROM assignments WHERE ended_at IS NULL AND status IN ('queued','starting','running','stop_requested') GROUP BY worker").all() as { worker: string; n: number }[];
  return new Map(rows.map(r => [r.worker, r.n]));
}

// 子 agent 的模型：工人就是模型页的这一个 API 模型，被删了就没有。
export const subagentModel = (ctx: WorkerContext, w: Worker): ApiModel | undefined => ctx.apiModels().find(m => m.id === w.model);

function installed(ctx: WorkerContext, w: Worker): string | undefined {
  if (w.adapter === 'yuan-agent') return subagentModel(ctx, w) ? undefined : '没有可用的模型';
  if (w.adapter === 'codex-acp') return ctx.env.HOME && codexLoggedIn(ctx.env.HOME) ? undefined : '未登录';
  if (w.adapter === 'acp') return scanAgents(agentDirs(ctx.env)).has(w.agent as string) ? undefined : '未安装';
  try { resolveExecutable(w.executable, ctx.env); return undefined; } catch { return '未安装'; }
}

export function workerStatus(ctx: WorkerContext, name: string, w: Worker, now: Date, blocked = blockedWorkers(ctx.ledger, { [name]: w }, now)): { ok: boolean; word: string } {
  const missing = installed(ctx, w); if (missing) return { ok: false, word: missing };
  if (w.adapter === 'yuan-agent' && (ctx.monthFull?.() ?? null) !== null) return { ok: false, word: '这个月花到上限了' };
  const until = blocked.get(name); if (!until) return { ok: true, word: '可用' };
  const day = until.toDateString() !== now.toDateString() ? `${until.getMonth() + 1}月${until.getDate()}日 ` : '';
  return { ok: false, word: `额度用完，约 ${day}${pad(until.getHours())}:${pad(until.getMinutes())} 恢复` };
}

// Claude Code、Codex 的 model 是命令行认的 id，换成名字由 http 那层做（要问连着的命令行）。
export function workerViews(ctx: WorkerContext, workers: WorkersRegistry, now: Date): WorkerView[] {
  const blocked = blockedWorkers(ctx.ledger, workers.workers, now);
  const running = runningCounts(ctx.ledger);
  return Object.entries(workers.workers).map(([name, w]) => {
    const family = familyOf(w);
    const base = { name, family, status: workerStatus(ctx, name, w, now, blocked), running: running.get(name) ?? 0 };
    if (w.adapter === 'yuan-agent') return { ...base, note: defaultNote(w.adapter, null), model: subagentModel(ctx, w)?.label ?? null };
    const model = cliModel(ctx.ledger, w);
    return { ...base, note: defaultNote(w.adapter, model, family), model };
  });
}
