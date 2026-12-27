import type { Ledger } from './db.ts';
import { classifyDenied } from '../workers/permission-policy.ts';

// 动作审批有显式 action；策略自动拒绝只有 request，仍走原来的受阻/提问分流。
// 汇报“被你拒了”额外要求看板审计，不能把策略拒绝归因给 Banz。
export function deniedActions(ledger: Ledger, ticketId: string, byUser = false): string[] {
  const audit = "EXISTS (SELECT 1 FROM board_audit WHERE action='approval.reject' AND target_id=approvals.id)";
  const rows = ledger.db.prepare(`SELECT detail FROM approvals WHERE ticket_id=? AND action='worker_permission' AND status='denied' AND ${byUser ? audit : `(json_type(detail,'$.action')='text' OR ${audit})`} ORDER BY rowid`).all(ticketId) as { detail: string }[];
  return [...new Set(rows.flatMap(row => {
    try {
      const detail = JSON.parse(row.detail) as { action?: string; request?: unknown };
      const action = detail.action ?? classifyDenied(detail.request);
      return action ? [action] : [];
    } catch { return []; }
  }))];
}
