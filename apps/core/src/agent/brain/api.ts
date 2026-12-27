// 走 API key 的前台：配置文件那家（id 'deepseek'）和主人在模型页加的（id api-*），pi Agent 跑一轮。
import { Agent } from '@earendil-works/pi-agent-core';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { isRetryableAssistantError } from '@earendil-works/pi-ai';
import type { AssistantMessage as LlmAssistant, Usage } from '@earendil-works/pi-ai';
import type { BrainId, Via } from '@yuan/shared';
import { modelFor } from '../model.ts';
import type { ModelSpec } from '../model.ts';
import type { BrainImage } from '../attachments.ts';
import { askError } from '../../secrets.ts';
import { noteFailure } from './failure.ts';
import { imageData, withBlindNote } from './cli.ts';
import { zeroUsage } from './types.ts';
import type { Availability, BrainMessage, BrainModel, BrainProvider, BrainTurn, BrainTurnInput, BrainTurnResult } from './types.ts';

// 一轮里先调工具再回话是好几次请求，用量要加起来；只取最后一条会漏掉前面的。
const addUsage = (a: Usage, m: LlmAssistant): Usage => ({ input: a.input + m.usage.input, cacheRead: a.cacheRead + m.usage.cacheRead, cacheWrite: a.cacheWrite + m.usage.cacheWrite,
  output: a.output + m.usage.output, totalTokens: a.totalTokens + m.usage.totalTokens,
  cost: { input: a.cost.input + m.usage.cost.input, cacheRead: a.cost.cacheRead + m.usage.cost.cacheRead, cacheWrite: a.cost.cacheWrite + m.usage.cost.cacheWrite, output: a.cost.output + m.usage.cost.output, total: a.cost.total + m.usage.cost.total } });

// OpenAI 那边报 "401: …"，Anthropic SDK 报 "401 {…}"。
export function errorStatus(message?: string): number | null {
  const match = /^\s*(\d{3})[:\s]/.exec(message ?? '');
  return match ? Number(match[1]) : null;
}
// 平台报的是 `402: {"message":"Insufficient Balance …"}`：留状态码和那句话，别的字段可能回显请求。
const ERROR_MAX = 200;
export function vendorError(raw: string, apiKey: string): string {
  const said = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)?.[1];
  const status = errorStatus(raw);
  return askError(new Error(said ? `${status === null ? '' : `${status} `}${said}` : raw), [apiKey]).slice(0, ERROR_MAX);
}
export function retryable(message: LlmAssistant): boolean {
  const classified = isRetryableAssistantError(message);
  const status = errorStatus(message.errorMessage);
  if (status !== null) return status === 408 || status === 409 || status === 429 || status >= 500;
  return classified || message.stopReason === 'error';
}
const textOf = (m: LlmAssistant) => m.content.flatMap((c) => c.type === 'text' ? [c.text] : []).join('');

export class ApiBrain implements BrainProvider {
  readonly id: BrainId;
  private readonly live = new Map<Via, Set<Agent>>();
  private readonly o: { spec: ModelSpec; apiKey: string; dataDir: string };
  constructor(o: { id: BrainId; spec: ModelSpec; apiKey: string; dataDir: string }) { this.id = o.id; this.o = { spec: o.spec, apiKey: o.apiKey, dataDir: o.dataDir }; }
  async detect(): Promise<Availability> {
    return modelFor(this.o.spec).got ? { ok: true } : { ok: false, reason: '模型没配好' };
  }
  health(): Promise<Availability> { return this.detect(); }
  async listModels(): Promise<BrainModel[]> {
    const { model, thinking } = this.o.spec;
    return [{ id: model, label: model, efforts: thinking === undefined ? [] : ['off', 'low', 'high'], ...(thinking !== undefined && { defaultEffort: thinking }) }];
  }
  async close(): Promise<void> { for (const agents of this.live.values()) for (const a of agents) a.abort(); }

  startTurn(input: BrainTurnInput): BrainTurn {
    const { spec, apiKey } = this.o;
    const { model, models, got, fetch } = modelFor(spec);
    if (!got) throw new Error('模型没配好');
    // pi-ai 只给 input 里有 image 的模型发图；看不了图的，历史里的图略过，这一轮和插话里的图补一句提示。
    const sees = got.input.includes('image');
    const user = (text: string, at: number, images: BrainImage[] = [], live = false): AgentMessage => ({ role: 'user', timestamp: at,
      content: !images.length ? text : sees ? [...images.map((i) => ({ type: 'image' as const, data: imageData(i), mimeType: i.mime })), { type: 'text' as const, text }]
        : live ? withBlindNote(text, images.length, input.standIn) : text });
    const message = (m: BrainMessage, live = false): AgentMessage => m.role === 'user'
      ? user(m.text, m.at, m.images, live)
      : { role: 'assistant', content: [{ type: 'text', text: m.text }], api: model.api, provider: spec.provider, model: spec.model,
        usage: zeroUsage(), stopReason: 'stop', timestamp: m.at };
    const thinkingLevel = (input.effort ?? spec.thinking ?? 'off') as 'off' | 'low' | 'high';
    // 系统提示和历史两轮之间不变才吃得到前缀缓存；每轮都变的背景拼在这一批第一条来话前面。
    const background = `<元·本轮背景>\n${input.prompt.turn}\n</元·本轮背景>\n\n`;
    const [first, ...rest] = input.pending;
    const pending = first ? [message({ ...first, text: background + first.text }, true), ...rest.map((m) => message(m, true))]
      : [user(background.trimEnd(), Date.now())];
    const history = [...input.historyNote ? [user(input.historyNote, input.history[0]?.at ?? Date.now())] : [], ...input.history.map((m) => message(m))];
    const a = new Agent({ initialState: { systemPrompt: input.prompt.system, model: got, tools: input.tools,
      messages: history, thinkingLevel },
    steeringMode: 'all',
    beforeToolCall: async ({ toolCall }) => {
      const reason = input.blockTool(toolCall.name);
      return reason === undefined ? undefined : { block: true, reason };
    },
    // long：支持的家（Anthropic、Bedrock、OpenAI Responses）缓存留 1 小时，主人隔半小时再问也命中。
    streamFn: (m, ctx, opts) => models.stream(m, ctx, { ...opts, apiKey, cacheRetention: 'long', ...(fetch && { fetch }),
      ...(spec.maxTokens !== undefined && { maxTokens: spec.maxTokens }) }) });
    const steers = new Map<AgentMessage, string>();
    a.subscribe((event) => {
      if (event.type === 'tool_execution_start') input.onEvent({ type: 'tool_start', id: event.toolCallId, name: event.toolName, args: event.args });
      else if (event.type === 'tool_execution_end') input.onEvent({ type: 'tool_end', id: event.toolCallId, name: event.toolName, result: event.result, isError: event.isError });
      else if (event.type === 'message_start') input.onEvent({ type: 'message_start', role: event.message.role === 'assistant' ? 'assistant' : 'user' });
      else if (event.type === 'message_end') {
        const steerId = steers.get(event.message);
        input.onEvent(steerId === undefined ? { type: 'message_end' } : { type: 'message_end', steerId });
      } else if (event.type === 'message_update') {
        input.onEvent(event.assistantMessageEvent.type === 'text_delta' ? { type: 'text', delta: event.assistantMessageEvent.delta } : { type: 'activity' });
      }
    });
    const agents = this.live.get(input.channel) ?? new Set<Agent>();
    agents.add(a); this.live.set(input.channel, agents);
    const done = (async (): Promise<BrainTurnResult> => {
      let last: LlmAssistant | undefined; let text = ''; let replies: LlmAssistant[] = [];
      try {
        const initialCount = a.state.messages.length + pending.length;
        await a.prompt(pending);
        // pi 循环里每次模型请求落一条 assistant 消息，各带这次请求的用量。
        replies = a.state.messages.slice(initialCount).filter((m): m is LlmAssistant => m.role === 'assistant');
        text = replies.flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text)).join('');
        const tail = a.state.messages.at(-1);
        if (tail?.role === 'assistant') last = tail;
      } catch (e) { noteFailure(this.o.dataDir, 'brain_turn_failed', e, { brain: this.id }); } // 底层错误可能带 key：只遮过再记日志，不往上传。
      finally { agents.delete(a); }
      const finished = last?.stopReason === 'stop' || last?.stopReason === 'length';
      const status = errorStatus(last?.errorMessage);
      return { status: finished ? 'finished' : last?.stopReason === 'aborted' ? 'aborted' : 'error', text, lastText: last ? textOf(last) : '',
        stopReason: last?.stopReason ?? 'error', usage: replies.reduce(addUsage, zeroUsage()), errorStatus: status,
        retry: finished || !last || retryable(last),
        ...(replies.length > 0 && { requests: replies.length, peakInput: Math.max(...replies.map((m) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite)) }),
        ...(!finished && last?.errorMessage && { error: vendorError(last.errorMessage, this.o.apiKey) }),
        ...(!finished && { failure: status === 429 ? 'rate_limit' as const : status === 401 || status === 402 ? 'auth' as const : 'other' as const }) };
    })();
    return {
      steer: (id, steerText, at, images) => { const m = user(steerText, at, images, true); steers.set(m, id); a.steer(m); },
      abort: () => a.abort(),
      done,
    };
  }
}
