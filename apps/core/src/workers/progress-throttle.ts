import { LEDGER_ONLY_EVENT_KINDS, PROGRESS_EVENT_KINDS, type WorkerEvent } from '@yuan/shared';

type Window = { lastPush: number; pending?: WorkerEvent; timer?: ReturnType<typeof setTimeout> };
const ledgerOnlyKinds: ReadonlySet<string> = new Set(LEDGER_ONLY_EVENT_KINDS);
const progressKinds: ReadonlySet<string> = new Set(PROGRESS_EVENT_KINDS);

export class ProgressThrottle {
  private readonly windows = new Map<string, Window>();
  private closed = false;
  private readonly publish: (event: WorkerEvent) => void;
  constructor(publish: (event: WorkerEvent) => void) { this.publish = publish; }
  push(event: WorkerEvent): void {
    if (this.closed) return;
    if (ledgerOnlyKinds.has(event.kind)) return;
    const window = this.windows.get(event.assignment_id);
    // 关键事件立即推，但不带出待推进展：否则工具调用越密，进展越突破每秒 1 条。
    // 所以推送顺序不保证 id 升序，看板按 id 排序。
    if (!progressKinds.has(event.kind)) {
      this.publish(event);
      return;
    }
    if (!window) {
      this.windows.set(event.assignment_id, { lastPush: Date.now() });
      this.publish(event);
      return;
    }
    window.pending = event;
    const remaining = 1000 - (Date.now() - window.lastPush);
    if (remaining <= 0) this.flush(window);
    else window.timer ??= setTimeout(() => { this.flush(window); }, remaining);
  }
  private flush(window: Window): void {
    clearTimeout(window.timer); window.timer = undefined;
    const event = window.pending; window.pending = undefined;
    if (this.closed || !event) return;
    window.lastPush = Date.now();
    this.publish(event);
  }
  close(): void {
    this.closed = true;
    // 待推进展已在 DB 中，关闭时丢弃；任何 timer 都不得再触碰 ledger。
    for (const window of this.windows.values()) clearTimeout(window.timer);
    this.windows.clear();
  }
}
