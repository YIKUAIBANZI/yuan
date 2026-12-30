import type { CoreEvent, PermissionPolicy, WorkerAdapter, WorkerEvent, WorkerHandle } from '@yuan/shared';
import type { Approver } from '../../agent/brain/types.ts';
import { SYSTEM_TIMEZONE, type Config } from '../../config.ts';
import type { RunSecurity } from '../../secrets.ts';
import type { checkDelivery } from '../../verify/delivery.ts';
import { emitInbox } from '../../ledger/inbox.ts';
import { ProgressThrottle } from '../progress-throttle.ts';
import type { Ledger } from '../../ledger/db.ts';
import { Tickets } from '../../ledger/tickets.ts';
import type { ExitCheck } from '../../ledger/reconcile.ts';
import type { ApiModel } from '../../agent/brain/api-models.ts';
import { installFloorShims, type FloorShims } from '../floor-shims.ts';
import type { WorkerIdentity } from '../sandbox.ts';
import type { runSandboxedTest } from '../srt.ts';
import type { Catalogs } from '../models.ts';
import type { WorkersRegistry } from '../registry.ts';
import { logFailure } from '../../log.ts';
import type { McpHub } from '../../agent/mcp.ts';
import { WorkerTools } from '../worker-tools.ts';
// 打断或停止后等工人回 cancelled 的宽限。claude-agent-acp 实测要 1 秒多才回，等太短会把正常停下的工人判成超时杀掉。
export const CANCEL_GRACE_MS = 10_000;
export type RunnerOptions = { config?: Config; runSecurity?: RunSecurity; delegationTimeoutMs?: number; ledger: Ledger; dataDir: string; workers: WorkersRegistry; env: NodeJS.ProcessEnv; adapter: WorkerAdapter; emit: (e: CoreEvent) => void; wakeRouter: () => void; wakeEffects: () => void; workerEvent?: () => void; confirmExit?: ExitCheck; cancelGraceMs?: number; identity?: WorkerIdentity; runTest?: typeof runSandboxedTest; checkDelivery?: typeof checkDelivery; externalTools?: () => McpHub | undefined; apiModels?: () => ApiModel[]; catalogs?: () => Pick<Catalogs, 'peek'> | undefined; approve?: Approver; policy?: () => PermissionPolicy };
/** WorkerRunner 各块共用的状态：句柄、进行中的派工，和发事件的两个动作。 */
export class RunnerState {
  readonly tickets: Tickets;
  readonly active = new Map<string, WorkerHandle>();
  readonly starting = new Map<string, Promise<unknown>>();
  readonly finishing = new Map<string, Promise<void>>();
  closing = false;
  readonly progress: ProgressThrottle;
  readonly verifying = new Map<string, AbortController>();
  readonly tools: WorkerTools;
  readonly shims: FloorShims;
  readonly options: RunnerOptions;
  constructor(options: RunnerOptions) { this.options = options; this.tickets = new Tickets(options.ledger); this.shims = installFloorShims(options.dataDir);
    this.tools = new WorkerTools({ hub: () => this.options.externalTools?.(), ledger: options.ledger, failed: (error) => this.note('worker_tool_port_failed', error), event: (id, kind, payload) => this.event(id, kind, payload), update: id => this.update(id) });
    this.progress = new ProgressThrottle((event) => {
      this.options.emit({ type: 'worker.event', data: event });
      this.update(this.tickets.assignment(event.assignment_id).ticket_id);
    });
  }
  note(type: string, error: unknown, fields: Record<string, unknown> = {}): void { logFailure(this.options.dataDir, this.options.config?.timezone ?? SYSTEM_TIMEZONE, type, error, fields); }
  update(ticketId: string): void {
    if (this.options.ledger.db.inTransaction) {
      queueMicrotask(() => {
        if (this.options.ledger.db.open)
          this.update(ticketId);
      });
      return;
    }
    emitInbox(this.options.ledger, this.options.emit);
    // 这一单派出、结束、验收时，它用到的前几单（随它验收）的看板状态跟着变。
    for (const id of [ticketId, ...this.tickets.inputIds(ticketId)]) {
      const view = this.tickets.view(id);
      if (view)
        this.options.emit({
          type: 'task.updated', data: view
        });
    }
  }
  /** 事务还没提交时先不推：回滚了账本里就没有这条，同一个号会给别的事件。 */
  private push(e: WorkerEvent): void {
    const { db } = this.options.ledger;
    if (!db.inTransaction) { this.progress.push(e); return; }
    queueMicrotask(() => { if (db.open && db.prepare('SELECT 1 FROM worker_events WHERE id=? AND assignment_id=? AND kind=? AND at=?').get(e.id, e.assignment_id, e.kind, e.at)) this.progress.push(e); });
  }
  event(id: string, kind: string, payload: unknown): void {
    const e = this.tickets.event(id, kind, payload); this.push(e);
    if (kind === 'verifying' || kind === 'upstream_retry') this.update(this.tickets.assignment(id).ticket_id);
    // 提交事件后巡检；不会在工人回调的事务里启动外部动作。
    queueMicrotask(() => { if (!this.closing) this.options.workerEvent?.(); });
  }
}
