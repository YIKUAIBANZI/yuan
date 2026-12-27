import { MAIN_CONV } from '@yuan/shared';
import { activityChanged, closeActivity } from '../../activities/record.ts';
import { writeActivity } from '../../activities/write.ts';
import { logMemory } from '../../log.ts';
import { ROLES } from '../../metrics/calls.ts';
import { readArchive } from '../../memory/archive.ts';
import { estimateTokens, assembleMemoryPrefix } from '../../memory/inject.ts';
import { memoryModelReady, memoryText } from '../../memory/llm.ts';
import { compact, planCompaction, readSummary, saveSummary, SUMMARY_CAP } from '../../memory/summary.ts';
import { fillRecents } from '../../recents/fill.ts';
import { refreshSuggestions } from '../../suggest/generate.ts';
import { lastSuggestedAt, liveSuggestions } from '../../suggest/store.ts';
import type { PulseRun } from '../../pulse/pulse.ts';
import type { TurnOutcome } from '../types.ts';
import { MEMORY_BUDGET, rawHistory } from '../view.ts';
import { errorFields } from './failures.ts';
import type { RunState } from './state.ts';

/** 回话之外在后台做的事：压缩历史、补记浅记、写活动日志、想推荐、每小时一拍。 */
export class Background {
  // 后台压缩历史，按范围各一趟；收尾时同样要等。
  readonly compactions = new Map<string, Promise<void>>();
  // 回完话后的补记排成一队：连着说两句时，第二趟要看得到第一趟落的。收尾时也要等。
  private queue: Promise<void> = Promise.resolve();
  get fills(): Promise<void> { return this.queue; }
  // 活动日志的标题另排一队：没人等它，不挡补记。收尾时也要等。
  private titles: Promise<void> = Promise.resolve();
  get activities(): Promise<void> { return this.titles; }
  // 上一次想推荐的时刻，成败都算；重启后从账本里最新一批接上。
  private lastSuggest: string | null;
  private readonly state: RunState;
  constructor(state: RunState) {
    this.state = state;
    this.lastSuggest = lastSuggestedAt(state.options.ledger);
  }
  /** 回话发出后在后台把过线的历史折进摘要；同一范围同时只有一趟，前台不等。 */
  compactLater(threadId: string, conv?: string): void {
    const scope = this.state.scopeOf(threadId, conv);
    if (this.compactions.has(scope) || this.state.stopping.signal.aborted) return;
    const { dataDir, config } = this.state.options;
    const p = this.compactAll(scope, threadId, conv).catch((error: unknown) => {
      // 摘要表没动，下一次回话发出时再试。
      if (!this.state.stopping.signal.aborted) logMemory(dataDir, config.timezone, { type: 'compact_failed', scope, error: String(error) });
    }).finally(() => this.compactions.delete(scope));
    this.compactions.set(scope, p);
  }
  private async compactAll(scope: string, threadId: string, conv?: string): Promise<void> {
    const { ledger, dataDir, config, env, runSecurity } = this.state.options;
    const archive = () => readArchive(dataDir, config.agent.device_id).filter((e) => e.conv === conv && (scope === 'all' || conv !== undefined || e.thread_id === threadId));
    let ready: boolean | undefined;
    // 存量很长时一趟连着折，直到线以下。
    while (!this.state.stopping.signal.aborted) {
      const prior = readSummary(ledger.db, scope);
      const events = archive(); const pendingIds = this.state.pendingOf(conv).map((p) => p.id);
      // 不折到还没处理的来话后面：它之后要是没人答，会排到更早的位置，折过了头就两边都没有它。
      const floor = Math.min(...events.filter((e) => pendingIds.includes(e.event_id)).map((e) => e.device_seq));
      const ordered = rawHistory({ events, summary: prior, tasks: this.state.threadTasks(threadId), pendingIds });
      const stop = ordered.findIndex((e) => e.device_seq > floor);
      const plan = planCompaction(stop < 0 ? ordered : ordered.slice(0, stop), prior?.tokens ?? 0);
      if (!plan) return;
      ready ??= this.state.options.compactModel !== undefined || await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) });
      if (!ready) return;
      const text = await compact({ prior: prior?.text ?? '', fold: plan.fold, complete: (system, prompt) => this.compactModel(system, prompt) });
      if (this.state.stopping.signal.aborted) return;
      // 模型调用期间 forget 可能擦了流水、清了摘要表；这时存下去会把擦掉的话写回摘要。
      const ids = new Set(archive().map((e) => e.event_id));
      if (readSummary(ledger.db, scope)?.uptoEventId !== prior?.uptoEventId || !plan.fold.every((e) => ids.has(e.event_id))) return;
      saveSummary(ledger.db, scope, { text, uptoEventId: plan.uptoEventId });
      const tokens = estimateTokens(text);
      if (tokens > SUMMARY_CAP) logMemory(dataDir, config.timezone, { type: 'compact_long', scope, tokens });
    }
  }
  /** 开旁聊时带走的摘要：主线按它自己的摘要范围，别的对话按 conv:<id>。 */
  summaryOf(conv: string): string | null {
    return readSummary(this.state.options.ledger.db, conv === MAIN_CONV ? this.state.scopeOf('thr-main') : this.state.scopeOf('', conv))?.text ?? null;
  }
  /** 旁聊收起时那句结论用压缩历史那一档模型；没配就抛，调用方退回原话开头。 */
  async conclusionModel(system: string, prompt: string): Promise<string> {
    const { config, env, runSecurity } = this.state.options;
    if (this.state.options.compactModel === undefined && !await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) })) throw new Error('没配整理记忆的模型');
    return this.compactModel(system, prompt);
  }
  private compactModel(system: string, prompt: string): Promise<string> {
    const { ledger, dataDir, config, env, runSecurity } = this.state.options;
    const signal = this.state.stopping.signal;
    return this.state.options.compactModel?.(system, prompt, signal)
      ?? memoryText({ config, env, ...(runSecurity && { runSecurity }), signal, system, prompt, record: { ledger, dataDir, role: ROLES.compact } });
  }
  /** 主人说话的轮回完话后，后台补记前台漏掉的浅记；前台不等，失败只记日志。 */
  /** 直连对话回完话也走这里补记。 */
  fillLater(owner: { id: string; text: string }[], reply: string): void {
    if (this.state.stopping.signal.aborted) return;
    const { dataDir, config } = this.state.options;
    this.queue = this.queue.then(() => this.fillOnce(owner, reply)).catch((error: unknown) => {
      if (!this.state.stopping.signal.aborted) logMemory(dataDir, config.timezone, { type: 'recents_fill_failed', error: String(error) });
    });
  }
  private async fillOnce(owner: { id: string; text: string }[], reply: string): Promise<void> {
    const { ledger, dataDir, config, env, runSecurity } = this.state.options;
    if (this.state.stopping.signal.aborted) return;
    // 没配能走的 API 模型就跳过，和压缩历史一样不算失败。
    if (this.state.options.fillModel === undefined && !await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) })) return;
    const signal = this.state.stopping.signal;
    const counts = await fillRecents({ ledger, timezone: config.timezone, now: this.state.now(), owner, reply,
      complete: (system, prompt) => this.state.options.fillModel?.(system, prompt, signal)
        ?? memoryText({ config, env, ...(runSecurity && { runSecurity }), signal, system, prompt, record: { ledger, dataDir, role: ROLES.recents } }) });
    // 只记个数，看补记是漏记还是乱记；不落文字。
    logMemory(dataDir, config.timezone, { type: 'recents_fill', ...counts });
  }
  /** 一轮收了尾：活动日志先落代码写的那句，再排队让便宜模型写标题和结果。text 是说出口的话或没成的原因。 */
  activityLater(turnId: string, outcome: TurnOutcome, text: string | null): void {
    const { ledger, dataDir, config, env, runSecurity, emit } = this.state.options;
    if (!closeActivity(ledger, turnId, outcome, text)) return;
    activityChanged(ledger, emit, turnId);
    this.titles = this.titles.then(async () => {
      const signal = this.state.stopping.signal;
      if (signal.aborted) return;
      if (this.state.options.activityModel === undefined && !await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) })) return;
      const wrote = await writeActivity(ledger, turnId, text, (system, prompt) => this.state.options.activityModel?.(system, prompt, signal)
        ?? memoryText({ config, env, ...(runSecurity && { runSecurity }), signal, system, prompt, record: { ledger, dataDir, role: ROLES.activity } }));
      if (wrote) activityChanged(ledger, emit, turnId);
    }).catch((error: unknown) => {
      if (!this.state.stopping.signal.aborted) logMemory(dataDir, config.timezone, { type: 'activity_write_failed', turn_id: turnId, ...errorFields(error) });
    });
  }
  /** 每分钟看一眼：上次想过之后又有过一轮、那一轮结束已满 10 分钟、眼下没有在跑的轮，就在后台想一批推荐。聊着的时候不想，一阵活动只想一次。 */
  suggestSoon(): void {
    if (this.state.stopping.signal.aborted || this.state.turns.size) return;
    const { ledger, dataDir, config } = this.state.options;
    const now = this.state.now();
    const ended = (ledger.db.prepare('SELECT MAX(ended_at) AS at FROM turns').get() as { at: string | null }).at;
    if (!ended || (this.lastSuggest && ended <= this.lastSuggest) || now.getTime() - Date.parse(ended) < 10 * 60_000) return;
    if (!ledger.db.prepare("SELECT 1 FROM inbound WHERE source='chat'").get()) return;
    this.lastSuggest = now.toISOString();
    this.queue = this.queue.then(() => this.suggestOnce()).catch((error: unknown) => {
      if (!this.state.stopping.signal.aborted) logMemory(dataDir, config.timezone, { type: 'suggest_failed', error: String(error) });
    });
  }
  private async suggestOnce(): Promise<void> {
    const { ledger, dataDir, config, env, runSecurity, emit } = this.state.options;
    if (this.state.stopping.signal.aborted) return;
    if (this.state.options.suggestModel === undefined && !await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) })) return;
    const signal = this.state.stopping.signal;
    const counts = await refreshSuggestions({ ledger, timezone: config.timezone, now: this.state.now(),
      memory: assembleMemoryPrefix(this.state.memoryInput(), MEMORY_BUDGET).text,
      complete: (system, prompt) => this.state.options.suggestModel?.(system, prompt, signal)
        ?? memoryText({ config, env, ...(runSecurity && { runSecurity }), signal, system, prompt, record: { ledger, dataDir, role: ROLES.suggest } }) });
    logMemory(dataDir, config.timezone, { type: 'suggest', ...counts });
    emit({ type: 'suggestions.updated', data: { suggestions: liveSuggestions(ledger) } });
  }
  /** 每小时一拍（pulse/）排进补记、推荐同一个后台队列；该不该判、判完起哪一轮都在 pulse/ 里。没有可用的模型就不跑。 */
  pulseSoon(run: PulseRun): Promise<void> {
    if (this.state.stopping.signal.aborted) return Promise.resolve();
    const { ledger, dataDir, config, env, runSecurity } = this.state.options;
    this.queue = this.queue.then(async () => {
      if (this.state.stopping.signal.aborted) return;
      if (this.state.options.pulseModel === undefined && !await memoryModelReady({ config, env, ...(runSecurity && { runSecurity }) })) return;
      const signal = this.state.stopping.signal;
      await run({ now: this.state.now(), memory: assembleMemoryPrefix(this.state.memoryInput(), MEMORY_BUDGET).text,
        complete: (system, prompt) => this.state.options.pulseModel?.(system, prompt, signal)
          ?? memoryText({ config, env, ...(runSecurity && { runSecurity }), signal, system, prompt, record: { ledger, dataDir, role: ROLES.pulse } }) });
    }).catch((error: unknown) => {
      if (!this.state.stopping.signal.aborted) logMemory(dataDir, config.timezone, { type: 'pulse_failed', error: String(error) });
    });
    return this.queue;
  }
}
