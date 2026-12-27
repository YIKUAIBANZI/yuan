// 主人接着的 API 模型：配置文件里那家（叫 deepseek）加模型页里加的。子 agent 工人从这里挑。
import type { BrainModelView, BrainPick } from '@yuan/shared';
import type { Config } from '../../config.ts';
import type { Ledger } from '../../ledger/db.ts';
import { resolveKey, type RunSecurity } from '../../secrets.ts';
import { getSetting } from '../../settings/store.ts';
import type { ModelSpec } from '../model.ts';
import { arrange, defaultPick, isCli, type BrainChain } from './chain.ts';
import { isCustom, labelOf, specOf, type CustomModels } from './custom.ts';
import type { BrainId, BrainProvider } from './types.ts';

export type ApiModel = { id: string; label: string; spec: ModelSpec };
export type KeyedApiModel = ApiModel & { apiKey: string };

type Selected = NonNullable<Config['models']['router']>;
export const providerSpec = (selected: Selected, provider: Config['providers'][string]): ModelSpec => ({
  provider: selected.provider, api: provider.api, baseUrl: provider.base_url, model: selected.model,
  ...(selected.thinking !== undefined && { thinking: selected.thinking }),
});

export function apiModels(config: Config, models: CustomModels): ApiModel[] {
  const router = config.models.router; const provider = router && config.providers[router.provider];
  return [...(router && provider ? [{ id: 'deepseek', label: router.model, spec: providerSpec(router, provider) }] : []),
    ...models.list().map(m => ({ id: m.id, label: labelOf(m), spec: specOf(m) }))];
}

// 挑的那个没了（模型页删掉了）就回到第一个，不让工人因为一条旧设置派不了。
export const chooseApiModel = (list: ApiModel[], id: string | null): ApiModel | undefined => list.find(m => m.id === id) ?? list[0];

export async function resolveApiModel(config: Config, models: CustomModels, id: string | null, security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<KeyedApiModel | null> {
  const picked = chooseApiModel(apiModels(config, models), id); if (!picked) return null;
  return keyApiModel(config, models, picked, security);
}

async function keyApiModel(config: Config, models: CustomModels, picked: ApiModel, security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity }): Promise<KeyedApiModel | null> {
  const provider = picked.id === 'deepseek' && config.models.router ? config.providers[config.models.router.provider] : undefined;
  const apiKey = provider ? await resolveKey(provider, security) : await models.keys.get(picked.id);
  return apiKey ? { ...picked, apiKey } : null;
}

// 整理记忆用哪个：主人挑过且还在的那个；没挑过或挑的不在了，配置文件那家优先，没有就第一个。
export const consolidateId = (list: { id: BrainId }[], chosen: string | undefined): BrainId | null =>
  (list.find(m => m.id === chosen) ?? list.find(m => m.id === 'deepseek') ?? list[0])?.id ?? null;

/** 整理记忆落到订阅 CLI 时实际用的：哪家、型号档位、怎么问。 */
export type CliPick = { id: BrainId; model: string; effort?: string; once: NonNullable<BrainProvider['once']> };
type Choosing = { config: Config; models: CustomModels; chain: BrainChain; ledger: Pick<Ledger, 'db'>;
  /** 这家现在列得出的型号；用不了给 undefined。看板拿快照里的，后台现问。 */
  listed: (id: BrainId, brain: BrainProvider) => Promise<BrainModelView[] | undefined> };
type Choice = { value: BrainId | null; options: { id: BrainId; label: string }[]; cli?: { id: BrainId; pick: BrainPick; once: CliPick['once'] } };
type NoticeChoice = Choice & { custom: boolean };

/** 最低档的模型会把框架标记和乱码吐进正文（12-10 汇报里漏出 <reasoning_effort>），系统回复默认 medium。 */
export function noticeEffort(efforts: readonly string[]): string | null {
  return efforts.find((e) => e.toLowerCase() === 'medium') ?? lowestEffort(efforts);
}

const EFFORT_RANK = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** 选列表里思考强度最低的那一档；认不出档位名就取第一个，没有档位返回 null。 */
export function lowestEffort(efforts: readonly string[]): string | null {
  if (!efforts.length) return null;
  let best = efforts[0] as string;
  let rank = EFFORT_RANK.indexOf(best.toLowerCase());
  for (const e of efforts.slice(1)) {
    const r = EFFORT_RANK.indexOf(e.toLowerCase());
    if (r >= 0 && (rank < 0 || r < rank)) { best = e; rank = r; }
  }
  return best;
}

// 只去掉停用的；yaml 里配的 deepseek 不进模型页次序，也算接着。
function activeApiModels(o: Pick<Choosing, 'config' | 'models' | 'chain'>): ApiModel[] {
  return apiModels(o.config, o.models).filter(({ id }) => !o.chain.isOff(id));
}

async function onceClis(o: Choosing) {
  const clis = await Promise.all(o.chain.order().map(async (id) => {
    const brain = o.chain.brains[id] as BrainProvider | undefined;
    if (!isCli(id) || !brain || o.chain.isOff(id)) return;
    const once = brain.once?.bind(brain);
    if (!once) return;
    const list = await o.listed(id, brain);
    const shown = arrange(list ?? [], o.chain.modelPrefs(id)).filter(m => !m.off);
    if (shown.length) return { id, label: o.chain.label(id) ?? id, once, shown };
  }));
  return clis.filter(c => c !== undefined);
}

function validPick(shown: BrainModelView[], pick: BrainPick | null | undefined): BrainPick | undefined {
  const model = shown.find(m => m.id === pick?.model);
  return pick && model && (pick.effort === null || model.efforts.includes(pick.effort)) ? pick : undefined;
}

/** 整理记忆能挑的：接着的 API 模型，加上能一次问答、在次序里、没停用、这会儿用得了的订阅 CLI。
 * CLI 的型号档位：主人点过的还开着就用它，不然跟这家的默认。 */
export async function consolidateChoice(o: Choosing): Promise<Choice> {
  const api = activeApiModels(o).map(m => ({ id: m.id, label: m.id === 'deepseek' ? o.config.models.consolidate?.model ?? m.label : m.label }));
  const clis = await onceClis(o);
  const options = [...api, ...clis.map(({ id, label }) => ({ id, label }))];
  const chosen = getSetting(o.ledger, 'models.consolidate');
  const value = consolidateId(options, chosen);
  const cli = clis.find(c => c.id === value);
  const saved = value === chosen ? getSetting(o.ledger, 'models.consolidate_pick') : null;
  const pick = cli && (validPick(cli.shown, saved) ?? defaultPick(validPick(cli.shown, o.chain.pick(cli.id)), cli.shown));
  return { value, options, ...(cli && pick && { cli: { id: cli.id, pick, once: cli.once } }) };
}

/** 系统回复能挑的和当前生效的：没专门挑时默认跟当前大脑（chain 首选）用同一个型号、medium 档（没有就最低档）。 */
export async function noticeChoice(o: Choosing): Promise<NoticeChoice> {
  const api = activeApiModels(o).map(m => ({ id: m.id, label: m.label }));
  const clis = await onceClis(o);
  const options = [...api, ...clis.map(({ id, label }) => ({ id, label }))];
  const savedId = getSetting(o.ledger, 'models.notice');
  const custom = Boolean(savedId && options.some(m => m.id === savedId));
  const value = custom ? savedId as BrainId
    : o.chain.chain().find(id => options.some(m => m.id === id)) ?? options[0]?.id ?? null;
  const cli = clis.find(c => c.id === value);
  const lowOf = (shown: BrainModelView[], preferred?: string): BrainPick | undefined => {
    const m = shown.find(x => x.id === preferred) ?? shown[0];
    return m && { model: m.id, effort: noticeEffort(m.efforts) };
  };
  const savedPick = custom ? getSetting(o.ledger, 'models.notice_pick') : null;
  const pick = !cli ? undefined
    : validPick(cli.shown, savedPick) ?? lowOf(cli.shown, (custom ? o.chain.pick(cli.id) : o.chain.brainPick(cli.id) ?? o.chain.pick(cli.id))?.model);
  return { custom, value, options, ...(cli && pick && { cli: { id: cli.id, pick, once: cli.once } }) };
}

/** 后台记忆调用要顶替 yaml 那档的：模型页加的 API 模型或订阅 CLI；落到配置文件那家就照旧走 yaml 的档。
 * 挑的是 API 模型就不去问各家 CLI；问也只拿它记着的型号列表，不为每次后台调用另起进程探登录，没登录那次问答自己会空手回来、落到 yaml 的档。 */
export async function consolidatePick(o: Omit<Choosing, 'listed'> & { security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity } }): Promise<KeyedApiModel | CliPick | undefined> {
  const chosen = getSetting(o.ledger, 'models.consolidate');
  const api = activeApiModels(o);
  const { value, cli } = api.some(m => m.id === chosen) ? { value: chosen ?? null, cli: undefined }
    // 列不出来就当这一家用不了；原因由各家自己记。
    : await consolidateChoice({ ...o, listed: (_, brain) => brain.listModels().catch(() => undefined) });
  if (cli) return { id: cli.id, model: cli.pick.model, ...(cli.pick.effort !== null && { effort: cli.pick.effort }), once: cli.once };
  const picked = api.find(m => m.id === value && isCustom(m.id));
  return picked ? await keyApiModel(o.config, o.models, picked, o.security) ?? undefined : undefined;
}

/** 系统回复实际要调用的模型（API 或订阅 CLI）；配置文件那家在默认模式下关闭思考档。 */
export async function noticePick(o: Omit<Choosing, 'listed'> & { security: { env: NodeJS.ProcessEnv; runSecurity?: RunSecurity } }): Promise<KeyedApiModel | CliPick | undefined> {
  const chosen = getSetting(o.ledger, 'models.notice');
  const api = activeApiModels(o);
  const resolved = chosen && api.some(m => m.id === chosen) ? { value: chosen, cli: undefined }
    // 列不出来就当这一家用不了；原因由各家自己记。
    : await noticeChoice({ ...o, listed: (_, brain) => brain.listModels().catch(() => undefined) });
  if (resolved.cli) {
    return { id: resolved.cli.id, model: resolved.cli.pick.model, ...(resolved.cli.pick.effort !== null && { effort: resolved.cli.pick.effort }), once: resolved.cli.once };
  }
  const picked = api.find(m => m.id === resolved.value);
  if (!picked) return undefined;
  const keyed = await keyApiModel(o.config, o.models, picked, o.security);
  if (!keyed) return undefined;
  if (keyed.id === 'deepseek' && keyed.spec.thinking !== undefined) {
    const spec = { ...keyed.spec };
    delete spec.thinking;
    return { ...keyed, spec };
  }
  return keyed;
}
