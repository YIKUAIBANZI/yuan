import type { AgentStatus, CoreEvent } from '@yuan/shared';
import { LIVE_ASSIGNMENT_TICKETS_SQL } from '../ledger/assignments.ts';
import type { Ledger } from '../ledger/db.ts';

// 浮窗那句「正在做什么」：由代码按这一轮的工具事件生成，变了才推。
export function tasksRunning(ledger: Ledger): number {
  return (ledger.db.prepare(`SELECT COUNT(*) n FROM (${LIVE_ASSIGNMENT_TICKETS_SQL})`).get() as { n: number }).n;
}

/** tools：这一轮正在跑的工具（toolCallId → doingText），按开始顺序。working：这一轮在做的那件活，没在跑工具时说它。 */
export function computeStatus(ledger: Ledger, turn: { id: string; tools: Map<string, string>; working?: string; asking?: AgentStatus['brain'] } | undefined): AgentStatus {
  const n = tasksRunning(ledger);
  if (turn) {
    const doing = [...turn.tools.values()].at(-1) ?? turn.working;
    const brain = turn.asking && { brain: turn.asking };
    return doing === undefined ? { state: 'think', doing: '在想', turn_id: turn.id, tasks_running: n, ...brain } : { state: 'work', doing, turn_id: turn.id, tasks_running: n, ...brain };
  }
  return n ? { state: 'work', doing: `后台 ${n} 个任务在跑`, turn_id: null, tasks_running: n } : { state: 'idle', doing: null, turn_id: null, tasks_running: 0 };
}

export class StatusFeed {
  private last = '';
  private readonly emit: (e: CoreEvent) => void;
  constructor(emit: (e: CoreEvent) => void) { this.emit = emit; }
  push(status: AgentStatus): void {
    const key = JSON.stringify(status);
    if (key === this.last) return;
    this.last = key;
    this.emit({ type: 'agent.status', data: status });
  }
}
