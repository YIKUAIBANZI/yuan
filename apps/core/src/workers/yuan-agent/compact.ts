// 长活不撑爆窗口：历史快满时把旧的一段折成摘要，接着在同一个会话里做。
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model, Usage } from '@earendil-works/pi-ai';
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { generateSummaryWithUsage } from '@earendil-works/pi-coding-agent';
import type { ModelSpec } from '../../agent/model.ts';
import { estimateTokens } from '../../memory/inject.ts';

// 目录里没有的模型按这个算；真窗口更小时服务商会报超长，那时再折一次。
const UNKNOWN_WINDOW = 128_000;
// 百万窗口也不攒到底：历史每次请求都重发一遍，越长越贵。
const MOST = 200_000;
const KEEP_RECENT = 20_000;
const HEAD = '前面做过的事太长，已经折成下面这份摘要，照它接着做，做完的别重做：\n';

/** 模型的窗口从 pi 自带的模型目录查：先认同一个服务地址的，再认同名的里最小的。 */
export function windowOf(spec: ModelSpec): number {
  const same = getBuiltinProviders().flatMap(p => getBuiltinModels(p) as Model<Api>[]).filter(m => m.id === spec.model);
  const host = new URL(spec.baseUrl).host;
  const here = same.filter(m => m.baseUrl && new URL(m.baseUrl).host === host);
  const windows = (here.length ? here : same).map(m => m.contextWindow);
  return windows.length ? Math.min(...windows) : UNKNOWN_WINDOW;
}

export const compactAt = (window: number) => Math.min(Math.floor(window * 0.8), MOST);

const size = (m: AgentMessage) => estimateTokens(JSON.stringify('content' in m ? m.content : m));
const isSummary = (m: AgentMessage) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(HEAD);

/** 下一次请求大约多大：最近一次回复报的真实用量，加上它后面新来的。 */
export function contextTokens(messages: AgentMessage[]): number {
  const last = messages.findLastIndex(m => m.role === 'assistant' && m.usage.totalTokens > 0);
  const used = last < 0 ? 0 : (messages[last] as { usage: Usage }).usage.totalTokens;
  return used + messages.slice(last + 1).reduce((n, m) => n + size(m), 0);
}

/** 折一次：系统提示和交代的话原样留，最近一段原样留，中间的变成摘要。没什么可折的回 undefined。 */
export async function compact(messages: AgentMessage[], o: { model: Model<Api>; stream: StreamFn; signal?: AbortSignal | undefined }): Promise<{ messages: AgentMessage[]; usage: Usage } | undefined> {
  let cut = messages.length; let kept = 0;
  // 最后一条再大也留着；再往前的，装不下就停。
  for (; cut > 0; cut--) {
    kept += size(messages[cut - 1] as AgentMessage);
    if (kept > KEEP_RECENT && cut < messages.length) break;
  }
  // 工具结果离不开叫它的那条，从那条回复开始留。
  while (cut > 0 && messages[cut]?.role === 'toolResult') cut--;
  const old = messages.slice(0, cut);
  const said = old.filter(m => m.role === 'system' || (m.role === 'user' && !isSummary(m)));
  const fold = old.filter(m => m.role === 'assistant' || m.role === 'toolResult');
  if (!fold.length) return undefined;
  const prior = old.find(isSummary) as { content: string } | undefined;
  const { text, usage } = await generateSummaryWithUsage(fold, o.model, undefined, undefined, undefined, o.signal,
    '用中文写。文件路径、命令、报错、试过不行的做法、还没做的步骤照原样写清楚。', prior?.content.slice(HEAD.length), 'off', o.stream);
  // 留下的回复还带着折之前的用量，清零，不然下一次又以为满了。
  const recent = messages.slice(cut).map(m => m.role === 'assistant' ? { ...m, usage: { ...m.usage, totalTokens: 0 } } : m);
  return { messages: [...said, { role: 'user', content: HEAD + text, timestamp: Date.now() }, ...recent], usage };
}
