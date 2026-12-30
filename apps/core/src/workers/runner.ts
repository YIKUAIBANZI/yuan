import type { Effect, WorkerHandle } from '@yuan/shared';
import { DelegationResponder } from '../agent/delegate.ts';
import { closePermissions } from './pending-permissions.ts';
import { PastWords } from './past-words.ts';
import { EffectDeferred } from '../ledger/effects.ts';
import { discardBranch } from '../ledger/task-files.ts';
import type { Tickets } from '../ledger/tickets.ts';
import { resumeDueQuota } from './quota-resume.ts';
import { executeApproval } from './run/approvals.ts';
import { cancel } from './run/cancel.ts';
import type { Evidence } from './run/completion-gate.ts';
import { effectFailed, notifyAlert, rejectPermission } from './run/effects.ts';
import { canSwitchTo, report } from './run/report.ts';
import { start } from './run/start.ts';
import { RunnerState, type RunnerOptions } from './run/state.ts';
import { sendSteer } from './run/steer.ts';
export { APPROVED_REASON } from './run/approvals.ts';
export { openWorkerEnv } from './run/open-env.ts';
export { STEER_RESUME_PROMPT } from './run/prompt.ts';
export class WorkerRunner {
  private readonly run: RunnerState;
  private readonly delegate: DelegationResponder;
  private readonly past: PastWords;
  private readonly dropped = new WeakSet<WorkerHandle>();
  get tickets(): Tickets { return this.run.tickets; }
  get activeCount(): number { return this.run.active.size; }
  private get options(): RunnerOptions { return this.run.options; }
  private event(id: string, kind: string, payload: unknown): void { this.run.event(id, kind, payload); }
  update(ticketId: string): void { this.run.update(ticketId); }
  constructor(options: RunnerOptions) {
    this.run = new RunnerState(options);
    this.delegate = new DelegationResponder({ ledger: options.ledger, dataDir: options.dataDir, config: options.config, env: options.env, runSecurity: options.runSecurity, timeoutMs: options.delegationTimeoutMs, updated: id => this.update(id), wakeRouter: options.wakeRouter, wakeEffects: options.wakeEffects });
    this.past = new PastWords({ ledger: options.ledger, dataDir: options.dataDir, config: options.config, env: options.env, runSecurity: options.runSecurity, done: options.wakeEffects });
  }
  /** 给巡检用：verifying 是本轮已结束、正在核实，整条跳过；held 是 runner 还握着句柄，进程退出会经结果或错误那条路收尾，巡检不抢。 */
  settling(assignmentId: string): 'verifying' | 'held' | null {
    if (this.run.verifying.has(assignmentId)) return 'verifying';
    return this.run.active.has(assignmentId) || this.run.starting.has(assignmentId) ? 'held' : null;
  }
  /** 巡检判成没动静时调：杀掉这一轮的进程，结果那条路会当断线处理，接着原会话续跑。 */
  reconnect(assignmentId: string): void {
    const handle = this.run.active.get(assignmentId);
    // 记事件又会叫起巡检，进程没退干净之前它还会判成没动静：同一个进程只断一次，不然自己叫自己停不下来。
    if (!handle || this.dropped.has(handle)) return;
    this.dropped.add(handle);
    this.event(assignmentId, 'stalled', { reason: '长时间没有动静，断开重连' });
    // 杀不干净时适配器的 result 会带着同一个错误走收尾。
    void handle.kill().catch((error: unknown) => this.run.note('worker_kill_failed', error, { assignment_id: assignmentId }));
  }
  /** 额度到点的单自动续上（规则见 quota-resume.ts），start 里每分钟调一次。 */
  resumeQuota(now: Date): string[] {
    if (this.run.closing) return [];
    const ids = resumeDueQuota(this.options.ledger, now, this.options.workers.workers);
    if (!ids.length) return ids;
    for (const id of ids) this.update(id);
    this.options.wakeEffects(); this.options.wakeRouter();
    return ids;
  }
  /** 重启对账时换人用。 */
  canSwitch = (worker: string): boolean => canSwitchTo(this.run, worker);
  report = (assignmentId: string, text: string, lastMessage?: string, eventKey?: string, evidence?: Evidence, unmarkedQuestion?: boolean): void => {
    report(this.run, assignmentId, text, lastMessage, eventKey, evidence, unmarkedQuestion);
  };
  async execute(effect: Effect): Promise<unknown> {
    const payload = JSON.parse(effect.payload) as {
      assignmentId: string;
      ticketId: string;
    };
    if (effect.kind === 'delegate_question') return this.delegate.execute(effect);
    if (effect.kind === 'notify') return notifyAlert(this.run, effect, payload);
    if (effect.kind === 'discard_branch') {
      const result = discardBranch(this.tickets, this.options.dataDir, payload.ticketId);
      this.update(payload.ticketId);
      return result;
    }
    if (effect.kind === 'reject_permission') return rejectPermission(this.run, effect, payload);
    if (effect.kind === 'execute_approval') return executeApproval(this.run, effect);
    if (effect.kind === 'send_steer')
      return sendSteer(this.run, payload.ticketId);
    if (effect.kind === 'send_cancel')
      return cancel(this.run, payload.assignmentId);
    if (effect.kind !== 'start_assignment' && effect.kind !== 'resume')
      throw new Error('不支持的 effect');
    if (this.run.active.has(payload.assignmentId))
      return '已发 prompt';
    const previous = this.run.starting.get(payload.assignmentId);
    if (previous)
      return previous;
    if (effect.kind === 'start_assignment' && !this.run.closing && this.tickets.assignment(payload.assignmentId).status === 'queued' && this.past.pending(payload.ticketId)) throw new EffectDeferred('先翻主人以前说过的话', 1000);
    const task = start(this.run, payload.assignmentId, effect.kind === 'resume');
    this.run.starting.set(payload.assignmentId, task);
    try {
      return await task;
    }
    finally {
      this.run.starting.delete(payload.assignmentId);
    }
  }
  effectFailed = (effect: Effect, reason: string): void => { effectFailed(this.run, effect, reason); };
  async close(): Promise<void> {
    closePermissions(this.options.ledger);
    this.run.progress.close();
    this.run.closing = true;
    await this.delegate.close();
    await this.past.close();
    for (const controller of this.run.verifying.values()) controller.abort();
    await Promise.allSettled([...this.run.starting.values()]);
    const stopped = await Promise.allSettled([...this.run.active.values()].map((h) => h.kill()));
    const failed = stopped.filter(result => result.status === 'rejected');
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), '无法确认所有工人进程组已退出');
  }
}
