// 每家工人能点名的模型和档位：命令行工人来自各家大脑的 listModels，子 agent 就是它那一个 API 模型。
// 派工时的校验和元看的工人清单共用这一份。
import type { ApiModel } from '../agent/brain/api-models.ts';
import type { BrainModel } from '../agent/brain/types.ts';
import type { Worker as WorkerDef, WorkersRegistry } from './registry.ts';

type Worker = Pick<WorkerDef, 'adapter' | 'agent' | 'model'>;
export type WorkerModelOption = { id: string; label: string; efforts: string[] };
export type CatalogDeps = { brains: () => Record<string, { listModels(): Promise<BrainModel[]> }>; apiModels: () => ApiModel[] };
export type ModelEffortCheck = { ok: true } | { ok: false; code: 'model_unknown' | 'effort_unknown'; text: string };

/** 工人对应模型页的哪一家：同一家的默认模型、档位和模型列表，大脑和工人共用。子 agent 不是哪一家。 */
export const brainOf = (w: Worker): string | undefined =>
  w.adapter === 'claude-agent-acp' ? 'claude' : w.adapter === 'codex-acp' ? 'codex' : w.adapter === 'acp' ? w.agent : undefined;
/** 设置页挑的是命令行的别名（opus、sonnet[1m]），工人开工回报的是全名，含着别名就算对上。 */
export const modelMatches = (got: unknown, want?: string | null): boolean => !want || got === want || (typeof got === 'string' && got.includes(want.replace(/\[[^\]]*\]$/, '')));
// 子 agent 的档位就是 pi 的 thinking；模型本身没开 thinking 的不给档位，硬开会让不支持的接口报错。
const THINKING = ['off', 'low', 'high'];

const apiCatalog = (deps: CatalogDeps, id: string | null | undefined): WorkerModelOption[] =>
  deps.apiModels().filter((m) => m.id === id).map((m) => ({ id: m.id, label: m.label, efforts: m.spec.thinking === undefined ? [] : THINKING }));

export async function workerCatalog(w: Worker, deps: CatalogDeps): Promise<WorkerModelOption[]> {
  if (w.adapter === 'yuan-agent') return apiCatalog(deps, w.model);
  return brainCatalog(brainOf(w) as string, deps);
}
async function brainCatalog(id: string, deps: CatalogDeps): Promise<WorkerModelOption[]> {
  const brain = deps.brains()[id];
  // 没连、没登录的命令行列不出模型，就是空的；它自己的 default（不报模型的 agent 是空串）等于不点名，不列。
  const listed = brain ? await brain.listModels().catch(() => []) : [];
  return optionsOf(listed);
}
function optionsOf(listed: BrainModel[]): WorkerModelOption[] {
  return listed.filter((m) => m.id !== 'default' && m.id !== '').map((m) => ({ id: m.id, label: m.label, efforts: m.efforts }));
}

// current：这个工人不点名时用的模型（模型页给这家挑的默认；跟账号默认是 null）。
export function checkModelEffort(catalog: WorkerModelOption[], current: string | null, model?: string, effort?: string): ModelEffortCheck {
  // 列不出来是不知道，不是不能：原样收下，由工人开工时的核对把关（设不上、对不上就不开工）。
  // 大脑那边的 CLI 没登录时工人照样能用，在这里拒会把能做的活挡掉。
  if (!catalog.length) return { ok: true };
  if (model !== undefined && !catalog.some((m) => m.id === model)) return { ok: false, code: 'model_unknown', text: `没有模型 ${model}。${modelLine(catalog)}` };
  if (effort === undefined) return { ok: true };
  const target = catalog.find((m) => m.id === (model ?? current));
  // 跟账号默认时不知道会落到哪个模型，哪个模型有这一档都认。
  const efforts = target ? target.efforts : [...new Set(catalog.flatMap((m) => m.efforts))];
  if (efforts.includes(effort)) return { ok: true };
  const who = target ? `模型 ${target.id}` : '这个工人';
  return { ok: false, code: 'effort_unknown', text: efforts.length ? `${who}没有档位 ${effort}，可选 ${efforts.join('/')}` : `${who}不能调档位` };
}

export const modelLine = (catalog: WorkerModelOption[]): string =>
  catalog.length ? `模型可选：${catalog.map((m) => (m.efforts.length ? `${m.id}（档位 ${m.efforts.join('/')}）` : m.id)).join('、')}` : '';

/** peek 不等：给已经取到的那份，顺手在后台去取；load 等这一家取完（元真的点名模型时用）。 */
export type Catalogs = { peek(worker: string): WorkerModelOption[]; load(worker: string): Promise<void> };
// 列模型要问各家 CLI：没登录、没装时每问一次都起进程、最长等 15 秒，所以一轮开头只看已经取到的。
// 列出来的各家自己缓存，再问不起进程；列不出来的隔 retryMs 才再问。
export function catalogCache(workers: () => WorkersRegistry | undefined, deps: CatalogDeps, retryMs: number, now: () => number = Date.now): Catalogs & { replace(id: string, list: BrainModel[]): void } {
  // 按模型页的哪一家缓存：同一家的几个工人共用一份。
  const got = new Map<string, WorkerModelOption[]>(); const failedAt = new Map<string, number>(); const pending = new Map<string, Promise<void>>();
  const fetch = (brain: string): Promise<void> => {
    const running = pending.get(brain);
    if (running) return running;
    // 列不出来（包括抛错）就是这一家没有可点名的模型，不连累别家、不让这一轮失败。
    const p = brainCatalog(brain, deps).catch((): WorkerModelOption[] => []).then((list) => {
      if (pending.get(brain) !== p) return;
      pending.delete(brain);
      if (list.length) { got.set(brain, list); failedAt.delete(brain); } else { got.delete(brain); failedAt.set(brain, now()); }
    });
    pending.set(brain, p);
    return p;
  };
  const due = (brain: string) => now() - (failedAt.get(brain) ?? -Infinity) >= retryMs;
  const brainFor = (worker: string) => { const w = workers()?.workers[worker]; return w && brainOf(w); };
  return {
    replace: (id, list) => { pending.delete(id); failedAt.delete(id); got.set(id, optionsOf(list)); },
    peek: (worker) => {
      const w = workers()?.workers[worker];
      if (w?.adapter === 'yuan-agent') return apiCatalog(deps, w.model);
      const brain = brainFor(worker);
      if (brain === undefined) return [];
      if (due(brain)) void fetch(brain);
      return got.get(brain) ?? [];
    },
    load: async (worker) => {
      const brain = brainFor(worker);
      if (brain !== undefined && due(brain)) await fetch(brain);
    },
  };
}
