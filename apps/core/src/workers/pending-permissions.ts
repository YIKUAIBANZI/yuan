import type { PermissionReply } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
const pending = new WeakMap<Ledger, Map<string, (value: PermissionReply) => void>>();
export function waitPermission(ledger: Ledger, id: string): Promise<PermissionReply> {
  return new Promise(resolve => {
    let map = pending.get(ledger);
    if (!map) {
      map = new Map();
      pending.set(ledger, map);
    }
    map.set(id, resolve);
  });
}
export function settlePermission(ledger: Ledger, id: string, cancelled = false): void {
  const map = pending.get(ledger);
  map?.get(id)?.({
    allow: false, reason: cancelled ? '任务已停止' : '主人拒绝了', cancelled
  });
  map?.delete(id);
}
// 审批批准后回给工人的仍是拒绝（ADR-034）：动作由 core 在工人停下后执行，工人拿不到执行能力。
// ACP 回复只带 reject_once，理由不随协议传给工人；由调用方另记事件。返回是否真有等着的请求。
export function settlePermissionApproved(ledger: Ledger, id: string, reason: string): boolean {
  const map = pending.get(ledger);
  const resolve = map?.get(id);
  resolve?.({ allow: false, reason, cancelled: false });
  map?.delete(id);
  return !!resolve;
}
export function closePermissions(ledger: Ledger): void {
  for (const id of pending.get(ledger)?.keys() ?? [])
    settlePermission(ledger, id, true);
}
export function cancelTicketPermissions(ledger: Ledger, ticketId: string): void {
  for (const id of pending.get(ledger)?.keys() ?? []) {
    if (ledger.db.prepare('SELECT 1 FROM approvals WHERE id=? AND ticket_id=?').get(id, ticketId))
      settlePermission(ledger, id, true);
  }
}
