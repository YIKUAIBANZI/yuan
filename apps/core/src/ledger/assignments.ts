import type { AssignmentStatus } from '@yuan/shared';
import type { Ledger } from './db.ts';
// 排队、启动和等待停止确认也属于未结束；unknown 不视为仍在跑。
export const LIVE_ASSIGNMENT_TICKETS_SQL = "SELECT ticket_id FROM assignments WHERE ended_at IS NULL AND status IN ('queued','starting','running','stop_requested')";
/** 主人暂停着的票（t 是 tickets）：判法和 pause.ts 的 isPaused 一样，给一次取一批的查询用。 */
export const PAUSED_SQL = "(t.status='waiting_user' AND EXISTS (SELECT 1 FROM assignments p WHERE p.id=(SELECT id FROM assignments WHERE ticket_id=t.id ORDER BY rowid DESC LIMIT 1) AND p.status='stopped' AND p.cancel_kind='pause'))";
/** 这张票最近一次开工用的任务分支；不带仓库或没开过工就没有。 */
export const ticketBranch = (ledger: Ledger, id: string) => (ledger.db.prepare('SELECT s.branch FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? AND s.branch IS NOT NULL ORDER BY a.rowid DESC LIMIT 1').get(id) as { branch: string } | undefined)?.branch;
const transitions: Record<AssignmentStatus, readonly AssignmentStatus[]> = {
  queued: ['starting', 'failed', 'stop_requested'], starting: ['running', 'failed', 'unknown', 'stop_requested'],
  running: ['completed', 'failed', 'unknown', 'stop_requested'], stop_requested: ['stopped', 'failed', 'completed'],
  unknown: ['failed','stop_requested'], stopped: [], completed: [], failed: [],
};
export function assignmentTransition(from: AssignmentStatus, to: AssignmentStatus): AssignmentStatus {
  if (!transitions[from].includes(to)) throw new Error(`非法 Assignment 转移 ${from} → ${to}`);
  return to;
}
export function stopStatus(reason: string): 'completed' | 'failed' {
  return reason === 'end_turn' ? 'completed' : 'failed';
}
