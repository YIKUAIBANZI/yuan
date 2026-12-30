import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MAIN_CONV } from '@yuan/shared';
import type { AgentStatus, AssistantMessage, CoreEvent, LastModelCall, Via } from '@yuan/shared';
import { apiModels, type ApiModel } from '../brain/api-models.ts';
import { BrainChain, HEALTH_EVERY_MS } from '../brain/chain.ts';
import type { AgentShelf, CliBrains } from '../brain/chain.ts';
import { CustomModels, isCustom, labelOf } from '../brain/custom.ts';
import type { BrainId, Approver } from '../brain/types.ts';
import type { Config } from '../../config.ts';
import type { Ledger, Inbound } from '../../ledger/db.ts';
import { LIVE_ASSIGNMENT_TICKETS_SQL, PAUSED_SQL } from '../../ledger/assignments.ts';
import { logFailure } from '../../log.ts';
import { readArchive } from '../../memory/archive.ts';
import { promptText } from '../../memory/format.ts';
import { redact } from '../../memory/redact.ts';
import { memoryPath } from '../../memory/paths.ts';
import type { MemoryWriter } from '../../memory/writer.ts';
import { monthFull } from '../../metrics/month.ts';
import type { ConsolidationRequest } from '../../memory/lane.ts';
import type { ModelKeys, RunSecurity } from '../../secrets.ts';
import { catalogCache } from '../../workers/models.ts';
import type { WorkersRegistry } from '../../workers/registry.ts';
import type { WorkerContext } from '../../workers/status.ts';
import type { McpToolInfo } from '../mcp.ts';
import type { PermissionPolicy } from '@yuan/shared';
import type { ContextTask, View } from '../view.ts';
import { StatusFeed, computeStatus } from '../status.ts';
import { voiceReply, type VoiceModel } from '../voice.ts';
import type { AckJudge } from '../ack.ts';
import { tasteBlock } from '../../taste/store.ts';
import { introBlock } from '../../intro/store.ts';
import type { ToolFactory, TurnEnd, YuanApi } from '../types.ts';
import { failureAction, failureCommand, failureHint } from './failures.ts';
import type { Turn } from './turn.ts';

export type YuanOptions = {
  dataDir: string; config: Config; ledger: Ledger; writer: MemoryWriter; env: NodeJS.ProcessEnv;
  workers?: WorkersRegistry; wakeEffects?: () => void; taskUpdated?: (id: string) => void;
  emit: (event: CoreEvent) => void; runSecurity?: RunSecurity; retryDelaysMs?: number[]; streamIdleTimeoutMs?: number;
  historyScope?: 'all' | 'thread';
  repoAliases?: Record<string, string>;
  // 派工时元看得见的外部工具目录，每轮现取。
  externalTools?: () => McpToolInfo[];
  /** 启动时外部工具还在连：第一轮等它们有了结果再拼工具。 */
  toolsReady?: () => Promise<void>;
  /** 一轮收了尾，不管怎么结束的：这一轮在主人 Chrome 里开的页该收拾了。 */
  turnOver?: (turnId: string) => void;
  consolidateNow?: () => Promise<ConsolidationRequest>;
  toolFactories?: ToolFactory[];
  /** 本机订阅 CLI 大脑；不给就只有 DeepSeek。 */
  brains?: CliBrains;
  /** 本机扫到的 agent 和怎么造它；看板连上、断开都经它。不给就只有上面给的这些。 */
  agents?: AgentShelf;
  /** 主人在模型页加的模型的密钥；不给就是真钥匙串。 */
  modelKeys?: ModelKeys;
  now?: () => Date;
  /** 测试替换压缩历史的那次模型调用；不给就走整理记忆那一档。 */
  compactModel?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 测试替换回完话后补记浅记的那次模型调用；不给就走整理记忆那一档。 */
  fillModel?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 测试替换写活动日志标题和结果的那次模型调用；不给就走整理记忆那一档。 */
  activityModel?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 测试替换想推荐的那次模型调用；不给就走整理记忆那一档。 */
  suggestModel?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 测试替换每小时一拍那次判断；不给就走整理记忆那一档。 */
  pulseModel?: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 测试替换系统回复的那次模型调用；null 跳过模型直接用兜底句，不给就走「系统回复」设置的那一档。 */
  voiceModel?: VoiceModel | null;
  /** 测试替换判「只是应一声」的那一问；null 是关掉这道闸。不给就按 agent/ack.ts 选的判断者。 */
  ackJudge?: AckJudge | null;
  /** 直连对话（和它的旁聊）来了话：交给本机 agent 那边，元不答。 */
  direct?: (conv: string) => void;
  /** 前台权限审批回调（如 rm 命中 ask 规则时弹 [拒]/[批] 卡）。 */
  approve?: Approver;
  /** 统一执行权限策略读取口；不给就现读账本 settings。 */
  policy?: () => PermissionPolicy;
};
/** 专岗的第二道：只做元交来的活。 */
export const laneOf = (conv: string) => `${conv}#2`;
/** 一轮的排队、执行、收尾、后台各块共用的那份东西：构造时给的依赖，和正在跑的轮、失败状态。 */
export class RunState {
  status: 'idle' | 'running' | 'failed' = 'idle';
  // 给 /api/health：本次启动后最近一次模型调用的结果（只在内存里，不落盘）。
  lastModelCall?: LastModelCall;
  failureText?: string;
  /** 最近一轮上下文的计量，给 /api/context/last；启动后还没跑过一轮就没有。 */
  lastContext?: { turn_id: string; at: string; layers: View['layers']; prefix_hash: string; history_note: boolean };
  // 每条对话各跑各的一轮，互不等：键是对话号，主线是 MAIN_CONV。专岗手上有一件时还能再接一件，键见 laneOf。
  readonly turns = new Map<string, Turn>();
  readonly failedConvs = new Map<string, string>();
  readonly stopping = new AbortController();
  readonly startCbs: Parameters<YuanApi['onTurnStart']>[0][] = [];
  readonly endCbs: ((end: TurnEnd) => void)[] = [];
  private readonly feed: StatusFeed;
  private readonly feeds = new Map<string, StatusFeed>();
  readonly options: YuanOptions;
  readonly chain: BrainChain;
  readonly models: CustomModels;
  /** 每个工人能点名的模型：一轮开头不等，用已经取到的；列不出来的隔一次探活的工夫再问。 */
  readonly catalogs = catalogCache(() => this.options.workers, { brains: () => this.chain.brains, apiModels: () => this.apiModels() }, HEALTH_EVERY_MS);
  constructor(options: YuanOptions, chain: BrainChain, models: CustomModels) {
    this.options = options;
    this.chain = chain;
    this.models = models;
    this.feed = new StatusFeed(options.emit);
  }
  now(): Date { return this.options.now?.() ?? new Date(); }
  /** 子 agent 工人能用的模型：和前台答话的是同一批。 */
  apiModels(): ApiModel[] { return apiModels(this.options.config, this.models); }
  /** 设置页和元挑工人看的是同一份工人状态。 */
  workerContext(): WorkerContext { return { ledger: this.options.ledger, env: this.options.env, apiModels: () => this.apiModels(), monthFull: () => monthFull(this.options.ledger, this.options.config), catalogs: this.catalogs }; }
  agentStatus(conv?: string): AgentStatus {
    if (conv === undefined) return computeStatus(this.options.ledger, this.turns.get(MAIN_CONV));
    // 后台任务算在主线上；旁聊没在跑就是闲着。
    const turn = this.turns.get(conv) ?? this.turns.get(laneOf(conv));
    return turn ? { ...computeStatus(this.options.ledger, turn), conv } : { state: 'idle', doing: null, turn_id: null, tasks_running: 0, conv };
  }
  /** 旁聊这一轮在不在跑、上一轮失败没有，给对话列表。 */
  convState(conv: string): 'idle' | 'running' | 'failed' { return this.turns.has(conv) || this.turns.has(laneOf(conv)) ? 'running' : this.failedConvs.has(conv) ? 'failed' : 'idle'; }
  refreshStatus(conv?: string): void {
    if (conv === undefined) { this.feed.push(this.agentStatus()); return; }
    const { emit } = this.options;
    // 旁聊的状态变了，左栏那一行也跟着变。
    const feed = this.feeds.get(conv) ?? new StatusFeed((e) => { emit(e); emit({ type: 'conversations.changed', data: {} }); });
    this.feeds.set(conv, feed);
    feed.push(this.agentStatus(conv));
  }
  memoryInput(): { index: string; profile: string; preferences: string; taste: string; intro: string } {
    const { dataDir } = this.options;
    const read = (path: string) => {
      try { return promptText(redact(readFileSync(memoryPath(dataDir, path, ['memory']), 'utf8')).text); }
      catch { return ''; } // 未初始化或文件缺失的不进入模型。
    };
    const taste = tasteBlock(this.options.ledger); const intro = introBlock(this.options.ledger) ?? '';
    if (!existsSync(resolve(dataDir, 'memory'))) return { index: '', profile: '', preferences: '', taste, intro };
    return { index: read('memory/MEMORY.md'), profile: read('memory/profile.md'), preferences: read('memory/preferences.md'), taste, intro };
  }
  logError(type: string, error: unknown, fields: Record<string, unknown> = {}): string {
    return logFailure(this.options.dataDir, this.options.config.timezone, type, error, fields);
  }
  savedReply(turnId: string): AssistantMessage | undefined {
    const { dataDir, config } = this.options;
    return readArchive(dataDir, config.agent.device_id).find((e): e is AssistantMessage => e.type === 'assistant_message' && e.turn_id === turnId);
  }
  scopeOf(threadId: string, conv?: string): string { return conv !== undefined ? `conv:${conv}` : this.options.historyScope === 'thread' ? threadId : 'all'; }
  pendingOf(conv?: string): Inbound[] { return conv === undefined ? this.options.ledger.pending() : this.options.ledger.pendingIn(conv); }
  /** 主动说的话发往哪：主线按渠道先后，别的对话只在看板里。 */
  proactiveVia(conv?: string): Via { return conv === undefined ? this.options.ledger.lastVia() : 'web'; }
  threadTasks(threadId: string): ContextTask[] {
    return this.options.ledger.db.prepare(`SELECT t.id,t.title,t.status,t.outcome,t.created_at,t.updated_at,t.id IN (${LIVE_ASSIGNMENT_TICKETS_SQL}) AS has_live_assignment,${PAUSED_SQL} AS paused,json_type(t.mandate,'$.repo') IS 'null' AS plain,b.name AS bot,(SELECT d.question FROM inbox_items i JOIN delegations d ON d.id=i.ref_id WHERE i.kind='question' AND i.status='open' AND d.ticket_id=t.id ORDER BY i.rowid DESC LIMIT 1) AS question,CASE WHEN t.status<>'ended' THEN (SELECT json_group_array(body) FROM (SELECT body FROM inbound WHERE ticket_id=t.id AND id LIKE 'choice:%' ORDER BY rowid DESC LIMIT 3)) END AS choices FROM subscriptions s JOIN tickets t ON t.id=s.ticket_id LEFT JOIN bots b ON b.id=t.bot_id WHERE s.thread_id=? ORDER BY t.rowid`).all(threadId) as ContextTask[];
  }
  /** 用「系统回复」模型把原本代码生成的提示说成元的话；调不到或失败退回 fallback。 */
  voice(o: { prompt: string; fallback: string; mustKeep?: string[]; turnId?: string | null; episodeId?: string | null; signal?: AbortSignal }): Promise<string> {
    const { dataDir, config, ledger, env, runSecurity, voiceModel } = this.options;
    const signal = o.signal ? AbortSignal.any([this.stopping.signal, o.signal]) : this.stopping.signal;
    return voiceReply({ dataDir, config, ledger, chain: this.chain, models: this.models, env, ...(runSecurity && { runSecurity }), signal, ...(voiceModel !== undefined && { override: voiceModel }) }, o);
  }
  /** 给主人看的那家的名字，和模型页一致。 */
  brainLabel(id: BrainId): string {
    if (id === 'deepseek') return 'DeepSeek';
    const custom = isCustom(id) ? this.models.get(id) : undefined;
    return custom ? labelOf(custom) : this.chain.label(id) ?? id;
  }
  fail(turnId: string, text: string, conv?: string): void {
    if (conv === undefined) { this.status = 'failed'; this.failureText = text; } else this.failedConvs.set(conv, text);
    const hint = failureHint(text); const command = failureCommand(text, this.options.dataDir); const action = failureAction(text);
    this.options.emit({ type: 'chat.done', data: { turn_id: turnId, event_id: null, text, ok: false, ...(hint !== undefined && { hint }), ...(command !== undefined && { command }), ...(action !== undefined && { action }), ...(conv !== undefined && { conv }) } });
  }
}
