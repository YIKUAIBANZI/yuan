import { homedir } from 'node:os';
import { GRANT_SCOPES, LOGIN_APPS, grantVerb, type GrantScope, type GrantTarget, type TaskGrantDetail } from '@yuan/shared';
import type { Ledger } from './db.ts';

export type TaskGrant = { id: string; ticket_id: string; target: GrantTarget; scope: GrantScope };

/** 这一轮此刻有效的授权。每次用都现查：票结束、once 那轮过去，下一次查就没有了。「一次」算在批准以后起的那一轮头上，批的时候已经在跑的那一轮用不到。 */
export function liveGrants(ledger: Ledger, ticketId: string, assignmentId: string): TaskGrant[] {
  const rows = ledger.db.prepare(`SELECT g.id,g.ticket_id,g.target,g.scope FROM task_grants g JOIN tickets t ON t.id=g.ticket_id
    WHERE g.ticket_id=? AND g.revoked_at IS NULL AND t.status<>'ended' AND (g.scope='ticket' OR g.used_by=? OR (g.used_by IS NULL AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.id=? AND a.started_at<=g.created_at))) ORDER BY g.rowid`)
    .all(ticketId, assignmentId, assignmentId) as (Omit<TaskGrant, 'target'> & { target: string })[];
  return rows.map((r) => ({ ...r, target: JSON.parse(r.target) as GrantTarget }));
}
export function addTaskGrant(ledger: Ledger, approvalId: string, ticketId: string, d: TaskGrantDetail, at: string): void {
  ledger.db.prepare('INSERT INTO task_grants(id,ticket_id,target,scope,created_at) VALUES(?,?,?,?,?)').run(approvalId, ticketId, JSON.stringify(d.grant), d.scope, at);
}
/** 工人真起来了才算用掉：没起成的那次不吃掉「一次」。 */
export function useOnceGrants(ledger: Ledger, ticketId: string, assignmentId: string): void {
  ledger.db.prepare("UPDATE task_grants SET used_by=? WHERE ticket_id=? AND scope='once' AND used_by IS NULL").run(assignmentId, ticketId);
}

const short = (path: string): string => { const home = homedir(); return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path; };
export function grantDetail(assignmentId: string, ask: { grant: GrantTarget; scope: GrantScope; why: string }): TaskGrantDetail {
  const g = ask.grant;
  const targets = g.can === 'read' ? [short(g.path)] : g.can === 'login' ? [LOGIN_APPS[g.app]] : [g.site ?? g.tool, ...(g.files ?? []).map(short)];
  return { action: 'task_grant', assignment_id: assignmentId, ...ask, targets, text: `${grantVerb(g)}：${targets.join('、')}（${GRANT_SCOPES[ask.scope]}）` };
}
