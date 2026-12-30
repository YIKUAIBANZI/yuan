// 只要这一块：包的总入口会连校验、流解析一起加载。
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import type { Model } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { ModelApi } from '@yuan/shared';
import type { Config } from '../config.ts';

/** 一个走 API 的模型：配置文件里那家，或主人在模型页加的。 */
export type ModelSpec = {
  provider: string; api: ModelApi; baseUrl: string; model: string;
  thinking?: 'off' | 'low' | 'high'; maxTokens?: number;
  /** 主人填的是完整地址：SDK 拼好路径后整个换掉。 */
  fullUrl?: boolean;
};

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function modelFor(spec: ModelSpec) {
  const { provider: providerName, api, baseUrl, model: id, thinking } = spec;
  // 只有确定收图的两家标 image；别的 OpenAI 兼容端点多半是纯文本模型，发图会直接报错。
  const sees = api === 'anthropic-messages' || new URL(baseUrl).hostname === 'api.openai.com';
  const base = { id, name: id, provider: providerName, baseUrl, reasoning: thinking !== undefined, input: sees ? ['text' as const, 'image' as const] : ['text' as const], cost: zeroCost,
    contextWindow: 128000, maxTokens: spec.maxTokens ?? 8000 };
  // OpenAI 官方让 pi 自己认；别家兼容接口大多不认 store、developer 角色和 max_completion_tokens。
  const model: Model<ModelApi> = api === 'anthropic-messages' ? { ...base, api }
    : { ...base, api, ...(new URL(baseUrl).hostname !== 'api.openai.com' && { compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens' as const,
      ...(thinking !== undefined && { thinkingFormat: 'deepseek' as const, requiresReasoningContentOnAssistantMessages: true }) } }) };
  const provider = createProvider({ id: providerName, baseUrl, auth: { apiKey: { name: 'yuan', resolve: async () => ({ auth: {} }) } }, models: [model],
    api: api === 'anthropic-messages' ? anthropicMessagesApi() : openAICompletionsApi() });
  const models = createModels(); models.setProvider(provider);
  const got = models.getModel(providerName, id);
  // 调用时才取 globalThis.fetch，测试换掉的 fetch 也认。
  const fetch: typeof globalThis.fetch | undefined = spec.fullUrl ? (_input, init) => globalThis.fetch(baseUrl, init) : undefined;
  return { model, models, got, fetch };
}

// Router 和独立代答共享 provider、模型及兼容参数；不共享 Agent 或聊天回合。
export function configuredModel(selected: NonNullable<Config['models']['router']>, providerConfig: Config['providers'][string]) {
  return modelFor({ provider: selected.provider, api: providerConfig.api, baseUrl: providerConfig.base_url, model: selected.model,
    ...(selected.thinking !== undefined && { thinking: selected.thinking }) });
}
