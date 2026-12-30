import type { Config, MODEL_TIERS } from '../config.ts';
import { configuredModel, modelFor } from '../agent/model.ts';
import type { Usage } from '@earendil-works/pi-ai';
import type { CliPick, KeyedApiModel } from '../agent/brain/api-models.ts';
import { errorStatus, vendorError } from '../agent/brain/failure.ts';
import { zeroUsage } from '../agent/brain/types.ts';
import { resolveKey } from '../secrets.ts';
import type { RunSecurity } from '../secrets.ts';
import type { Ledger } from '../ledger/db.ts';
import { logCall } from '../log.ts';
import type { Role } from '../metrics/calls.ts';

export type ModelTier = (typeof MODEL_TIERS)[number];
export type MemoryModelOptions = { config: Config; env: NodeJS.ProcessEnv; runSecurity?: RunSecurity; model?: ModelTier; signal?: AbortSignal; timeoutMs?: number };
// 整理和速记都在后台跑、没人等；带思考的模型（qwen3.8-flash 整理实测可想 5000 token）60 秒不够（第 163 条）。
export const MEMORY_MODEL_TIMEOUT_MS = 180_000;
export function memoryModelTier(config: Config, override?: ModelTier): ModelTier {
  return override ?? (config.models.consolidate ? 'consolidate' : 'router');
}
function memoryTiers(config: Config, override?: ModelTier): ModelTier[] {
  const primary = memoryModelTier(config, override);
  return [primary, ...(primary !== 'fallback' && config.models.fallback ? ['fallback' as const] : [])];
}

// 主人在模型页给整理记忆挑的：模型页加的 API 模型或订阅 CLI；没挑、挑的是配置文件那家、或取不到时给 undefined，照 yaml 的档走。
// 按 config 对象登记：后台各处拿的都是 core 那份运行中的 config，不用每个调用点再传一遍。
export type MemoryPick = () => Promise<KeyedApiModel | CliPick | undefined>;
const picks = new WeakMap<Config, MemoryPick>();
// 这个月走 API 的钱花到上限了：下面凡是要用密钥的都当没配，只剩订阅 CLI 能走。
const fulls = new WeakMap<Config, () => boolean>();
export function setMemoryPick(config: Config, pick: MemoryPick, full: () => boolean = () => false): void { picks.set(config, pick); fulls.set(config, full); }
const apiShut = (config: Config) => fulls.get(config)?.() === true;
// 指定了档（评测台、整理的变体）就照指定的走，不换成主人挑的。
const pickedFor = (options: Pick<MemoryModelOptions, 'config' | 'model'>) => options.model === undefined ? picks.get(options.config)?.() : undefined;

type Answer = { text: string; usage: Usage; stopReason: string; error?: string };
type Slot = { provider: string; modelId: string; cli: boolean; ask: (system: string, prompt: string) => Promise<Answer | null> };
// 主人挑的、yaml 的档都变成同一种问法，接口格式交给前台大脑同一个 modelFor。订阅 CLI 没有温度可设。
async function slotFor(options: MemoryModelOptions, tier: ModelTier, picked: KeyedApiModel | CliPick | undefined): Promise<Slot | undefined> {
  const timeoutMs = options.timeoutMs ?? MEMORY_MODEL_TIMEOUT_MS;
  if (picked && 'once' in picked) return { provider: picked.id, modelId: picked.model, cli: true, ask: async (system, prompt) => {
    const r = await picked.once({ system, prompt, model: picked.model, ...(picked.effort && { effort: picked.effort }), ...(options.signal && { signal: options.signal }), timeoutMs });
    return r && { ...r, stopReason: 'stop' };
  } };
  if (apiShut(options.config)) return undefined;
  const api = picked ? { ...modelFor(picked.spec), provider: picked.id, modelId: picked.spec.model, apiKey: picked.apiKey } : await yamlSlot(options, tier);
  if (!api) return undefined;
  const { model, models, fetch, apiKey } = api;
  return { provider: api.provider, modelId: api.modelId, cli: false, ask: async (system, prompt) => {
    const answer = await models.complete(model, { systemPrompt: system, messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] },
      // 新的 Claude 型号收到 temperature 直接回 400。
      { apiKey, maxRetries: 0, timeoutMs, signal: options.signal, ...(model.api !== 'anthropic-messages' && { temperature: 0 }), ...(fetch && { fetch }) })
      .catch((e: unknown) => ({ content: [], usage: zeroUsage(), stopReason: 'error', errorMessage: String(e) }));
    return { text: answer.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''), usage: answer.usage, stopReason: answer.stopReason,
      ...(answer.stopReason !== 'stop' && { error: vendorError(answer.errorMessage ?? `没答完（${answer.stopReason}）`, apiKey) }) };
  } };
}
async function yamlSlot(options: MemoryModelOptions, tier: ModelTier) {
  const selected = options.config.models[tier];
  const provider = selected && options.config.providers[selected.provider];
  if (!selected || !provider) return undefined;
  const apiKey = await resolveKey(provider, options);
  return apiKey ? { ...configuredModel(selected, provider), provider: selected.provider, modelId: selected.model, apiKey } : undefined;
}

/** 整理记忆先用的那家的地址：lane 开跑前看它在不在线。null：首选是订阅 CLI，交给它直接连。 */
export async function memoryBaseUrl(config: Config): Promise<string | null | undefined> {
  const picked = await picks.get(config)?.();
  if (picked && 'once' in picked) return null;
  if (apiShut(config)) return undefined;
  if (picked) return picked.spec.baseUrl;
  const selected = config.models[memoryModelTier(config)];
  return selected ? config.providers[selected.provider]?.base_url : undefined;
}

export class MemoryModelError extends Error {
  readonly model: ModelTier; readonly tokens: number;
  constructor(model: ModelTier, tokens: number, why: string[]) { super(`模型没答上：${why.join('；') || '没有能用的'}`); this.model = model; this.tokens = tokens; }
}

type Recording = { ledger: Ledger; dataDir: string; role: Role; episodeId?: string | null };
// 先问主人挑的，再按 yaml 的档一档档往下；主人挑的那次对外算第一档。
// 网络失败、没正常收尾直接换下一档；accept 抛错（格式不对、空答）在同一档最多再问到 tries 次。
async function ask<T>(options: MemoryModelOptions & { record?: Recording; onAttempt?: (model: ModelTier) => void },
  system: string, prompt: string, tries: number, accept: (text: string, cli: boolean) => T): Promise<{ value: T; model: ModelTier; tokens: number }> {
  const tiers = memoryTiers(options.config, options.model);
  const picked = await pickedFor(options);
  const steps = [...(picked ? [{ tier: tiers[0] as ModelTier, picked }] : []), ...tiers.map(tier => ({ tier, picked: undefined }))];
  const why: string[] = [];
  let tokens = 0; let calls = 0; let last = tiers[0] as ModelTier;
  for (const step of steps) {
    last = step.tier; options.onAttempt?.(step.tier);
    if (options.signal?.aborted) continue;
    const slot = await slotFor(options, step.tier, step.picked);
    if (!slot) continue;
    for (let attempt = 0; attempt < tries; attempt++) {
      const start = performance.now();
      const answer = await slot.ask(system, prompt);
      // CLI 没答上：原因它自己记过 brain_once_failed。
      if (!answer) { why.push(`${slot.provider} 没答上`); break; }
      tokens += answer.usage.input + answer.usage.output + answer.usage.cacheRead + answer.usage.cacheWrite;
      if (options.record) logCall(options.record.ledger, options.record.dataDir, options.config.timezone, { turn_id: null, episode_id: options.record.episodeId ?? null, role: options.record.role, provider: slot.provider,
        model: slot.modelId, attempt: ++calls, usage: answer.usage, ttft_ms: null, duration_ms: performance.now() - start, stop_reason: answer.stopReason,
        ...(answer.error && { error: answer.error, error_status: errorStatus(answer.error) }) });
      if (answer.stopReason !== 'stop') { why.push(`${slot.provider} ${answer.error ?? answer.stopReason}`); break; }
      try { return { value: accept(answer.text, slot.cli), model: step.tier, tokens }; }
      // 不记报错原文：里面是模型的回话。
      catch (e) { why.push(`${slot.provider} 答的格式不对（${(e as Error).name}）`); }
    }
  }
  throw new MemoryModelError(last, tokens, why);
}

// CLI 不能强制 JSON 输出，常包一层 ```json 围栏。
const jsonOf = (text: string, cli: boolean): unknown => JSON.parse(cli ? text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/, '$1') : text);
export function memoryJSON<T>(options: MemoryModelOptions & {
  prompt: string; parse: (value: unknown) => T; onAttempt?: (model: ModelTier) => void;
  // 评测台的裁判和假主人也用它，但不进元的账本，所以可不给。
  record?: Recording;
}): Promise<{ value: T; model: ModelTier; tokens: number }> {
  return ask(options, options.prompt, '请按上述规格输出 JSON。', 2,
    (text, cli) => options.parse(jsonOf(text, cli)));
}

/** 代答、看交付、审旧测试：规矩和材料分开给，每家只问一次，格式不对就换下一家。 */
export const JUDGE_TIMEOUT_MS = 60_000;
export async function askJSON<T>(options: MemoryModelOptions & { system: string; prompt: string; parse: (value: unknown) => T; record?: Recording }): Promise<T> {
  return (await ask({ timeoutMs: JUDGE_TIMEOUT_MS, ...options }, options.system, options.prompt, 1, (text, cli) => options.parse(jsonOf(text, cli)))).value;
}

/** 有没有一档能走：主人挑的那个取得到，或 yaml 里的服务商取得到 key。没有就不发起后台调用，也不记失败。 */
export async function memoryModelReady(options: Pick<MemoryModelOptions, 'config' | 'env' | 'runSecurity'>): Promise<boolean> {
  const picked = await pickedFor(options);
  if (apiShut(options.config)) return picked !== undefined && 'once' in picked;
  if (picked) return true;
  for (const tier of memoryTiers(options.config)) {
    const selected = options.config.models[tier];
    const provider = selected && options.config.providers[selected.provider];
    if (selected && provider && await resolveKey(provider, options)) return true;
  }
  return false;
}

/** 出纯文本的同一套调用；空答或没正常收尾就换备用档。 */
export async function memoryText(options: MemoryModelOptions & { system: string; prompt: string; record?: Recording }): Promise<string> {
  return (await ask(options, options.system, options.prompt, 1, (text) => {
    const out = text.trim(); if (!out) throw new Error('空答'); return out;
  })).value;
}
