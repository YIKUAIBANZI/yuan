import type { Approval, CorePushEvidence, Ticket, WorkerSession } from '@yuan/shared';
import { actionLabel } from '@yuan/shared';
// 审批批准后的动作只由 core 执行（ADR-034）；工人永远拿不到被批准动作的执行能力。
// key 是 worker_permission 卡 detail.action（如 push）；没注册的动作卡上不出批准按钮。
export type ApprovalExecutorInput = {
  signal?: Pick<AbortSignal, 'aborted'>;
  approval: Approval; detail: Record<string, unknown>; ticket: Ticket; dataDir: string;
  /** 最近一回合的工人会话（worktree、分支、基线）；读不到为 null。 */
  session: WorkerSession | null;
  /** 工人最近一次正常结束时 core 的核实是否全过；没证据算没过。 */
  verified: boolean;
  /** 往账本记一条 core_push 证据事件。 */
  record: (payload: CorePushEvidence) => void;
};
// 批准时绑定的对象已经变了（例如分支又多了提交）：这张卡作废，不执行，重新出卡。
export class ApprovalExpired extends Error {}
// 确定没投递出去，重做不会做成两次。别的报错都当不知道做没做成。
export class ApprovalNotSent extends Error {}
/** approvals.exec_result。redo：批过的那次上传确定没发出去，工人可以在原单照原样再做一次，不用再批。 */
export type ExecResult = { ok: boolean | null; text?: string; reason?: string; expired?: true; redo?: true };
export type ApprovalExecutor = (input: ApprovalExecutorInput) => Promise<string>;
const executors = new Map<string, ApprovalExecutor>();
export function registerApprovalExecutor(action: string, fn: ApprovalExecutor): void {
  if (executors.has(action)) throw new Error(`审批执行器重复注册：${action}`);
  executors.set(action, fn);
}
export function executorFor(action: unknown): ApprovalExecutor | undefined {
  return typeof action === 'string' ? executors.get(action) : undefined;
}
// 仅测试用。
export function clearApprovalExecutors(): void { executors.clear(); }
// steer_action（写 grants + 放行补充）、task_grant（写 task_grants + 原单续跑）由 core 内建处理，恒可批；其他审批看有没有执行器。
export function approvalApprovable(a: Pick<Approval, 'action' | 'status'>, detail: unknown): boolean {
  if (a.status !== 'pending') return false;
  if (a.action === 'steer_action' || a.action === 'task_grant') return true;
  if (a.action !== 'worker_permission' || !detail || typeof detail !== 'object') return false;
  return !!executorFor((detail as { action?: unknown }).action);
}
// 卡上/汇报里的处理提示：按动作有没有执行器决定能不能批准。
export function approvalHint(actions: string[]): string {
  const can = actions.filter(action => executorFor(action));
  if (actions.length && can.length === actions.length) return '可以批准或拒绝';
  if (!can.length) return '现在只能拒绝，批准还没开放';
  return `${can.map(actionLabel).join('、')} 可以批准，其余现在只能拒绝`;
}
