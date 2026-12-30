import { existsSync } from 'node:fs';
import { convThread, getConv } from '../conversations/store.ts';
import type { AgentStatus, FailureAction, LastModelCall, Via } from '@yuan/shared';
import { consolidatePick, resolveApiModel, type ApiModel, type KeyedApiModel } from './brain/api-models.ts';
import { BrainChain } from './brain/chain.ts';
import { CustomModels } from './brain/custom.ts';
import { Background } from './run/background.ts';
import { errorFields, failureAction, failureCommand, failureHint } from './run/failures.ts';
import { Publisher } from './run/publish.ts';
import { Queue } from './run/queue.ts';
import { Recovery } from './run/recover.ts';
import { RunState, type YuanOptions } from './run/state.ts';
import { warm, type ToolDeps } from './run/toolbox.ts';
import { seedLegacyReports } from '../ledger/reports.ts';
import { attachFile } from './turns.ts';
import { logMemory } from '../log.ts';
import { readArchive } from '../memory/archive.ts';
import { assembleMemoryPrefix } from '../memory/inject.ts';
import { setMemoryPick } from '../memory/llm.ts';
import { monthFull } from '../metrics/month.ts';
import type { PulseRun } from '../pulse/pulse.ts';
import { keychainModelKeys, resolveKey } from '../secrets.ts';
import type { WorkersRegistry } from '../workers/registry.ts';
import type { WorkerContext } from '../workers/status.ts';
import type { TurnEnd, YuanApi } from './types.ts';
import { MEMORY_BUDGET } from './view.ts';

const BRAIN_RETRY_MS = 30_000;

export { STREAM_IDLE_TIMEOUT_MS, THINK_TIMEOUT_MS } from './run/attempt.ts';
export type { YuanOptions } from './run/state.ts';

/** 元对外的那一面：把 run/ 里的几块接起来，对外的调用原样转给持有它的那一块。 */
export class Yuan implements YuanApi {
  readonly chain: BrainChain;
  readonly models: CustomModels;
  private readonly state: RunState;
  private readonly background: Background;
  private readonly toolDeps: ToolDeps;
  private readonly publisher: Publisher;
  private readonly recovery: Recovery;
  private readonly queue: Queue;
  private readonly brainRetryTimer: NodeJS.Timeout;
  constructor(options: YuanOptions) {
    this.models = new CustomModels(options.ledger.db, options.modelKeys ?? keychainModelKeys({ env: options.env, ...(options.runSecurity && { runSecurity: options.runSecurity }) }));
    this.chain = new BrainChain(options.ledger.db, options.brains ?? {}, (worse) => {
      options.emit({ type: 'brain.changed', data: {} });
      // 掉线也重试的话，两条都没答上的对话会互相叫醒，一刻不停。
      if (!worse) this.retryWaiting();
    }, options.agents);
    this.chain.configModel = options.config.models.router !== null;
    this.state = new RunState(options, this.chain, this.models);
    this.background = new Background(this.state);
    this.toolDeps = { state: this.state, catalogs: this.catalogs, kick: () => this.kick(), stopTicket: (id) => this.queue.stopTicket(id) };
    this.publisher = new Publisher(this.state, this.background, () => this.kick());
    this.recovery = new Recovery(this.publisher);
    this.queue = new Queue(this.publisher, this.toolDeps);
    this.brainRetryTimer = setInterval(() => {
      try { this.queue.retryChats(); }
      catch (error) { logMemory(options.dataDir, options.config.timezone, { type: 'brain_retry_failed', ...errorFields(error) }); }
    }, BRAIN_RETRY_MS);
    this.brainRetryTimer.unref();
    // 主人下一句落盘前，「停了」还没写好就用现成那句先发掉，免得排到他新话后面。
    options.writer.beforeUser = (conv) => this.publisher.flushStop(conv);
    // 整理记忆这些后台调用每次现问主人在模型页挑了谁，改了不用重启。
    setMemoryPick(options.config, () => consolidatePick({ config: options.config, models: this.models, chain: this.chain, ledger: options.ledger,
      security: { env: options.env, ...(options.runSecurity && { runSecurity: options.runSecurity }) } }), () => monthFull(options.ledger, options.config) !== null);
    seedLegacyReports(options.ledger,readArchive(options.dataDir,options.config.agent.device_id));
  }

  get catalogs(): RunState['catalogs'] { return this.state.catalogs; }

  // 状态
  get status(): 'idle' | 'running' | 'failed' { return this.state.status; }
  // 给 /api/health：本次启动后最近一次模型调用的结果（只在内存里，不落盘）。
  get lastModelCall(): LastModelCall | undefined { return this.state.lastModelCall; }
  /** 最近一轮上下文的计量，给 /api/context/last；启动后还没跑过一轮就没有。 */
  get lastContext(): RunState['lastContext'] { return this.state.lastContext; }
  get failureText(): string | undefined { return this.state.failureText; }
  get failureHint(): string | undefined { return failureHint(this.state.failureText); }
  get failureCommand(): string | undefined { return failureCommand(this.state.failureText, this.state.options.dataDir); }
  /** 不给 conv 是主线。 */
  failureAction(conv?: string): FailureAction | undefined { return failureAction(conv === undefined ? this.state.failureText : this.state.failedConvs.get(conv)); }
  agentStatus(conv?: string): AgentStatus { return this.state.agentStatus(conv); }
  /** 旁聊这一轮在不在跑、上一轮失败没有，给对话列表。 */
  convState(conv: string): 'idle' | 'running' | 'failed' { return this.state.convState(conv); }
  refreshStatus(conv?: string): void { this.state.refreshStatus(conv); }
  onTurnStart(cb: Parameters<YuanApi['onTurnStart']>[0]): void { this.state.startCbs.push(cb); }
  onTurnEnd(cb: (end: TurnEnd) => void): void { this.state.endCbs.push(cb); }

  // 排队和调度
  kick(): void { this.queue.kick(); }
  report(now: number): void { this.queue.report(now); }
  stop(via: Via, conv?: string): Promise<'stopped' | 'idle'> { return this.queue.stop(via, conv); }
  /** 模型那头改过了（加、换、接上）也叫这里：没答上的那句马上重跑，不等下一次定时重试。 */
  retryWaiting(): void { this.queue.retryWaiting(); }
  /** H7：上次没收尾的轮。可反复跑，结果不变。 */
  recoverInterrupted(): Promise<void> { return this.recovery.run(); }
  async settled(): Promise<void> { await Promise.all(this.queue.tasks.values()); await Promise.all(this.queue.intents); await Promise.all(this.background.compactions.values()); await Promise.all(this.publisher.stopVoices); await this.background.fills; await this.background.activities; }
  async close(): Promise<void> {
    clearInterval(this.brainRetryTimer);
    this.state.stopping.abort();
    for (const turn of this.state.turns.values()) { turn.abort.abort(); turn.brain?.abort(); }
    await Promise.all(this.queue.tasks.values()); await Promise.all(this.queue.intents); await Promise.all(this.background.compactions.values()); await Promise.all(this.publisher.stopVoices); await this.background.fills; await this.background.activities;
    await this.chain.close();
  }

  // 模型和工人
  /** 子 agent 工人能用的模型：和前台答话的是同一批。 */
  apiModels(): ApiModel[] { return this.state.apiModels(); }
  apiModel(id: string | null): Promise<KeyedApiModel | null> {
    const { env, runSecurity } = this.state.options;
    return resolveApiModel(this.state.options.config, this.models, id, { env, ...(runSecurity && { runSecurity }) });
  }
  /** 有没有一家能答话的缺着 key；本机 agent 用自己的登录，看板加的模型存进来时就带着 key，只有配置文件那家会缺。 */
  async keyPresent(): Promise<boolean> {
    if (this.chain.ready().some((id) => id !== 'deepseek')) return true;
    const { config, env, runSecurity } = this.state.options;
    const selected = config.models.router;
    const provider = selected && config.providers[selected.provider];
    return !!provider && !!await resolveKey(provider, { env, runSecurity });
  }
  /** 运行中的工人表：设置页改完重叠到它上面，元和派活马上看得到。 */
  get workers(): WorkersRegistry | undefined { return this.state.options.workers; }
  /** 设置页和元挑工人看的是同一份工人状态。 */
  workerContext(): WorkerContext { return this.state.workerContext(); }
  /** 启动或切主大脑后给排第一的 CLI 先起好进程，减少首句冷启动等待；fallbackChannel 让首次切到的提供方也能在当前渠道预热。
   * 工具只拿去报清单（Claude 握手时就要），真调用走那一轮自己的。 */
  warm(fallbackChannel?: Via): Promise<void> { return warm(this.toolDeps, fallbackChannel); }

  // 记忆、说话、后台
  memoryInput(): { index: string; profile: string; preferences: string; taste: string; intro: string } { return this.state.memoryInput(); }
  memoryStatus(): { injection_tokens: number; injection_budget: number; truncated: string[] } {
    // 记忆块和线程无关，现算一遍就是下一轮会带的那份。
    const prefix = assembleMemoryPrefix(this.state.memoryInput(), MEMORY_BUDGET);
    return { injection_tokens: prefix.tokens, injection_budget: MEMORY_BUDGET, truncated: prefix.truncated };
  }
  /** 用「系统回复」模型把原本代码生成的提示说成元的话；调不到或失败退回 fallback。 */
  voice(o: Parameters<RunState['voice']>[0]): Promise<string> { return this.state.voice(o); }
  /** 开旁聊时带走的摘要：主线按它自己的摘要范围，别的对话按 conv:<id>。 */
  summaryOf(conv: string): string | null { return this.background.summaryOf(conv); }
  externalReady(scope: string, turn: string): boolean | 'stopped' {
    const db = this.state.options.ledger.db;
    if (scope !== 'main' && !getConv(db, scope)) return false;
    const status = db.prepare("SELECT status FROM turns WHERE id=? AND coalesce(conv,'main')=?").pluck().get(turn, scope) as string | undefined;
    return status === 'stopped' ? 'stopped' : status !== undefined && status !== 'running';
  }

  publishExternal(scope: string, turn: string, text: string, files: string[]): void {
    const turnId = 'turn-external-' + turn;
    if (this.state.options.ledger.hasReply(turnId)) return;
    const conv = scope === 'main' ? undefined : scope;
    const parent = this.state.options.ledger.db.prepare('SELECT inbound_id FROM replies WHERE turn_id=?').get(turn) as { inbound_id: string } | undefined;
    for (const path of files) if (existsSync(path)) attachFile(this.state.options.ledger, turnId, path, this.state.now().toISOString());
    this.publisher.publishReply({ turnId, text, inboundIds: [parent?.inbound_id ?? 'external:' + turn], via: 'web', proactive: true,
      threadId: conv ? convThread(conv) : 'thr-main', conv, files });
  }

  /** 旁聊收起时那句结论用压缩历史那一档模型；没配就抛，调用方退回原话开头。 */
  conclusionModel(system: string, prompt: string): Promise<string> { return this.background.conclusionModel(system, prompt); }
  /** 主人说话的轮和直连对话回完话后，后台补记。 */
  fillLater(owner: { id: string; text: string }[], reply: string): void { this.background.fillLater(owner, reply); }
  suggestSoon(): void { this.background.suggestSoon(); }
  pulseSoon(run: PulseRun): Promise<void> { return this.background.pulseSoon(run); }
}
