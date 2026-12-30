// 工人此刻能不能派、用哪个模型：看板和元挑工人看的是同一份。
import type { WorkerQuota, WorkerView } from '@yuan/shared';
import type { ApiModel } from '../agent/brain/api-models.ts';
import { agentDirs, agentOf, scanAgents } from '../agent/brain/catalog.ts';
import type { Ledger } from '../ledger/db.ts';
import { latestQuotas, type QuotaSample } from '../metrics/quota-latest.ts';
import { codexLoggedIn } from './codex.ts';
import { resolveExecutable } from './env.ts';
import { modelOnly, needsTopUp, quotaUntil, quotaWindowMins, quotaWord } from './quota.ts';
import { brainOf, modelMatches, type Catalogs } from './models.ts';
import type { Worker, WorkersRegistry } from './registry.ts';

export type WorkerContext = { ledger: Ledger; env: NodeJS.ProcessEnv; apiModels: () => ApiModel[];
  /** 这个月走 API 的钱到没到上限（metrics/month.ts）：到了是那个数，自带工人先不派。 */
  monthFull?: () => number | null;
  /** 各家已经列出来的型号，找水平相近的用（workers/peers.ts）。 */
  catalogs?: Pick<Catalogs, 'peek'> | undefined };

export const FAMILY = { 'claude-agent-acp': 'Claude Code', 'codex-acp': 'Codex', 'yuan-agent': '子 agent' } as const;
// 模型页接上的第三方 agent 用目录里的名字。
export const familyOf = (w: Worker): string => w.adapter === 'acp' ? agentOf(w.agent as string)?.label ?? String(w.agent) : FAMILY[w.adapter];

/**
 * 撞限额之后的读数能不能证明额度回来了。samples 是这一家还在周期里、这次的型号用得到的各窗口最新读数。
 * 任何一个窗口是 0% 都不算：分不清工人用的是哪组模型，宁可晚放，不拿别组的余量放行。
 * 撞的那个窗口要有之后的新读数；原话没说是哪个窗口，就每个窗口都要。旧读数不当有额度。
 */
function quotaBack(samples: QuotaSample[], quota: WorkerQuota, at: Date): boolean {
  if (samples.some((s) => s.used_pct >= 100)) return false;
  const mins = quotaWindowMins(quota);
  const hit = mins === null ? samples : samples.filter((s) => s.window_mins === mins);
  return hit.length > 0 && hit.every((s) => Date.parse(s.at) > at.getTime());
}

// 整个账号的窗口。只管某个型号的（seven_day_opus 这类）不在里面；纯数字是只报一组额度的第三方工人。
const ACCOUNT_WINDOW = /^(?:five_hour|seven_day|primary|secondary|\d+)$/;
/** 读数到这个数就当用完：再派过去，开工没几步就停。 */
const USED_UP_PCT = 99;
// 「组/分钟」窗口的组名（Antigravity 的「Gemini Models/10080」）；不分组的是 undefined。
const windowGroup = (window: string) => window.includes('/') ? window.slice(0, window.lastIndexOf('/')) : undefined;
/** 型号 id 里带着组名里的词就算那组：gemini-… 归「Gemini Models」，claude-…、gpt-… 归「Claude and GPT models」。认不出、没挑型号是 undefined。 */
function modelGroup(model: string | null, groups: string[]): string | undefined {
  const fit = groups.filter((g) => g.toLowerCase().split(/\W+/).some((word) => word !== '' && word !== 'and' && word !== 'models' && model?.toLowerCase().includes(word)));
  return fit.length === 1 ? fit[0] : undefined;
}

// ran 是撞的那一轮真用的型号，named 是派工点名的。
type Hit = { worker: string; at: string; ran: string | null; named: string | null; quota: WorkerQuota };
const ROUND_MODEL = "(SELECT json_extract(i.payload,'$.model') FROM worker_events i WHERE i.assignment_id = a.id AND i.kind = 'init_verified' ORDER BY i.id DESC LIMIT 1)";
const quotaHits = (ledger: Ledger): Hit[] => (ledger.db.prepare(`SELECT a.worker, e.payload, e.at, ${ROUND_MODEL} AS ran, json_extract(t.mandate,'$.model') AS named
  FROM worker_events e JOIN assignments a ON a.id = e.assignment_id JOIN tickets t ON t.id = a.ticket_id WHERE e.kind = 'worker_quota' ORDER BY e.id`).all() as (Omit<Hit, 'quota'> & { payload: string })[])
  .map(({ payload, ...r }) => ({ ...r, quota: JSON.parse(payload) as WorkerQuota }));
/** since 之后新开的一轮正常做完了没有；fits 挑哪些型号的才算数。被补充打断的那一轮也记成 completed，不算做完。 */
const workedSince = (ledger: Ledger, worker: string, since: string, fits: (model: string | null) => boolean = () => true): boolean =>
  (ledger.db.prepare(`SELECT ${ROUND_MODEL} AS model FROM assignments a WHERE a.worker = ? AND a.status = 'completed' AND a.cancel_kind IS NULL AND a.started_at > ?
    AND NOT EXISTS (SELECT 1 FROM worker_events e WHERE e.assignment_id = a.id AND e.kind = 'worker_quota')`).all(worker, since) as { model: string | null }[]).some((r) => fits(r.model));

/** 只是型号用完的那次，这个型号是不是也跟着没额度。null 是没挑、跟账号默认：那一轮也没点名，用的就是同一个默认。 */
function sharesLimit(hit: Hit, model: string | null): boolean {
  if (/switch to Gemini models/i.test(hit.quota.raw)) return !/gemini/i.test(model ?? '');
  return hit.ran === null || (model === null ? hit.named === null || !modelMatches(hit.ran, hit.named) : modelMatches(hit.ran, model));
}

/** 最近一次撞的是余额用完、之后没做成过一轮：什么时候充值不知道，不标成挡住，但换人别换给它。 */
export function outOfMoney(ledger: Ledger, worker: string): boolean {
  const last = quotaHits(ledger).findLast((h) => h.worker === worker);
  return last !== undefined && needsTopUp(last.quota) && !workedSince(ledger, worker, last.at);
}

// 两样都算挡住：额度事件给的恢复时间还没到，或最新读数里额度已经用完。都挡着时取晚的那个。
// 提前放开有两种：之后新开的一轮正常做完了，或之后读到的额度回来了。事件本身留着不删。
// 都按这次要用的型号看：model 不给就是模型页给这家挑的。额度分组的，分不清是哪组时有一组用完就算，宁可晚放。
export function blockedWorkers(ledger: Ledger, workers: WorkersRegistry['workers'], now: Date, model?: string): Map<string, Date> {
  const blocked = new Map<string, Date>(); const hits = quotaHits(ledger);
  const samples = latestQuotas(ledger, (name) => workers[name] && brainOf(workers[name]), now);
  // 过了周期的组不在最新读数里，从流水里数，不然它的型号会认不出。
  const grouped = ledger.db.prepare("SELECT DISTINCT window FROM quota_samples WHERE who = ? AND window LIKE '%/%' AND at > ?");
  for (const [worker, w] of Object.entries(workers)) {
    const family = brainOf(w); const using = model ?? cliModel(ledger, w);
    const groups = [...new Set((grouped.all(`brain:${family}`, new Date(now.getTime() - 7 * 86_400_000).toISOString()) as { window: string }[]).map((r) => windowGroup(r.window) as string))];
    const group = modelGroup(using, groups);
    const mine = samples.filter((s) => s.family === family && (group === undefined || (windowGroup(s.window) ?? group) === group));
    // 整个账号的和只是型号的各看最近一次，免得一个盖住另一个。
    const own = hits.filter((h) => h.worker === worker && !needsTopUp(h.quota));
    const account = own.findLast((h) => !modelOnly(h.quota)); const only = own.findLast((h) => modelOnly(h.quota) && sharesLimit(h, using));
    const held = (hit: Hit | undefined, readings: QuotaSample[], fits?: (m: string | null) => boolean): Date[] => {
      if (!hit) return [];
      const at = new Date(hit.at); const until = quotaUntil(hit.quota, at);
      return until > now && !workedSince(ledger, worker, hit.at, fits) && !quotaBack(readings, hit.quota, at) ? [until] : [];
    };
    const ends = [
      ...held(account, mine),
      // Claude 单个型号的额度没有自己的读数，账号的读数证明不了它回来了。
      ...held(only, mine.filter((s) => windowGroup(s.window) !== undefined), (m) => only !== undefined && sharesLimit(only, m)),
      ...mine.filter((s) => s.used_pct >= USED_UP_PCT && (s.resets_at !== null || s.window_mins !== null) && (ACCOUNT_WINDOW.test(s.window) || windowGroup(s.window) !== undefined)
        && !workedSince(ledger, worker, s.at, (m) => { const g = modelGroup(m, groups); return g === undefined || (windowGroup(s.window) ?? g) === g; }))
        .map((s) => new Date(s.resets_at !== null ? Date.parse(s.resets_at) : Date.parse(s.at) + (s.window_mins as number) * 60_000)),
    ];
    const until = new Date(Math.max(0, ...ends.map((d) => d.getTime())));
    if (until > now) blocked.set(worker, until);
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
export type ModelPick = { model: string; effort?: string };
/** 票上给这个工人点名的型号和档位：换给它时记的那份优先；派工时点名的是按头一个接活的那家挑的，别家不认。 */
export function pickOn(mandate: string, worker: string, isFirst: boolean): Partial<ModelPick> | undefined {
  const m = JSON.parse(mandate) as Partial<ModelPick> & { switch_models?: Record<string, ModelPick> };
  return m.switch_models?.[worker] ?? (isFirst ? { ...m.model !== undefined && { model: m.model }, ...m.effort !== undefined && { effort: m.effort } } : undefined);
}
export const firstWorkerOf = (ledger: Ledger, ticketId: string): string | undefined => (ledger.db.prepare('SELECT worker FROM assignments WHERE ticket_id=? ORDER BY rowid LIMIT 1').get(ticketId) as { worker: string } | undefined)?.worker;
export const namedOn = (ledger: Ledger, ticket: { id: string; mandate: string }, worker: string): Partial<ModelPick> | undefined => pickOn(ticket.mandate, worker, firstWorkerOf(ledger, ticket.id) === worker);
/** 开工用的那份：模型页删了重加、换了名字的同一家，派工时点名的照认。 */
export function namedPick(ledger: Ledger, workers: WorkersRegistry['workers'], ticket: { id: string; mandate: string }, worker: string): Partial<ModelPick> {
  const w = workers[worker]; const first = workers[firstWorkerOf(ledger, ticket.id) as string];
  return pickOn(ticket.mandate, worker, first?.adapter === w?.adapter && first?.agent === w?.agent && first?.model === w?.model) ?? {};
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
  const until = blocked.get(name);
  return until ? { ok: false, word: quotaWord(until, now) } : { ok: true, word: '可用' };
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
