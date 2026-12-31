import { isAbsolute } from 'node:path';
import type { Assignment, CompletionCriterion, CorePushEvidence, Ticket } from '@yuan/shared';
import { realpathSync } from 'node:fs';
import { deniedActions } from '../../ledger/approval-actions.ts';
import { classifyDenied } from '../permission-policy.ts';
import { criteriaOf, reconcileRefs, type CompletionEvidence, type Drift } from '../completion.ts';
import type { VerifyReport } from '../../verify/index.ts';
import { looksLikeUnmarkedQuestion } from '../question.ts';
import { actionLabel } from '@yuan/shared';
import { ofOthers, withoutFollowers } from '../refs-snapshot.ts';
import { sameBaseline, touchedBy } from './refs-touched.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import type { RunnerState } from './state.ts';
// 没有验收报告的旧证据（核实前落盘的、测试直接传的）按完成标准判，和接验收之前一样。
export type Evidence = CompletionEvidence & Partial<Pick<VerifyReport, 'checks' | 'tamper' | 'test_edits' | 'verdict'>>;
// 按级别补跑的全量也在 verification 里：票上的每项都要有，有的每项都要过。
export const passed = (criteria: CompletionCriterion[], evidence: Evidence | undefined): boolean => !!evidence && criteria.every((c) => evidence.verification.some((v) => v.criterion === c)) && evidence.verification.every((v) => v.status === 'pass') && (evidence.verdict ?? 'pass') === 'pass';
// 高风险改动核实全过也停下等元 review（TECH B11 分级 L4）。
export const reviewLines = (evidence: Evidence): string[] => evidence.level?.review && evidence.verification.every((v) => v.status === 'pass') && (evidence.verdict ?? 'pass') === 'pass' ? [`高风险改动，核实全过，等元 review：${evidence.level.summary}`] : [];
/** 主人在权限里把推送设成了「禁止」。每次现读：派活以后、批准以后改的都算。 */
export const pushDenied = (run: RunnerState): boolean => (run.options.policy?.() ?? getPermissionPolicy(run.options.ledger)).rules.push === 'deny';
export function completionBlockers(run: RunnerState, a: Assignment, ticket: Ticket) {
  const db = run.options.ledger.db; const s = run.tickets.session(a.session_id);
  const approvals = db.prepare("SELECT action,detail,status FROM approvals WHERE ticket_id=? AND status IN ('denied','pending') ORDER BY rowid").all(ticket.id) as { action: string; detail: string; status: string }[];
  const denied = approvals.filter(row => row.status === 'denied');
  const pending = approvals.filter(row => row.status === 'pending');
  const mandate = JSON.parse(ticket.mandate) as { declared_actions?: string[]; needs_approval?: string[]; tests_not_run?: string; tests_not_run_reason?: string };
  const rejected = new Set(deniedActions(run.options.ledger, ticket.id));
  const needs = [...mandate.needs_approval ?? []].filter(action => !rejected.has(action));
  const attempted = new Set(approvals.map(row => {
    // 账本里读不出的一行认不出动作，不算工人试过。
    try { return classifyDenied((JSON.parse(row.detail) as { request: unknown }).request); } catch { return null; }
  }));
  for (const action of mandate.declared_actions ?? []) if (!rejected.has(action) && attempted.has(action as ReturnType<typeof classifyDenied>) && !needs.includes(action)) needs.push(action);
  // 已批准且 core 执行成功的动作不再挡完成；已批准但未执行/执行失败/结果未知的，一律挡住（fail closed）。
  const executed = new Set<string>(); const done: string[] = []; let approvedOpen: { action: string; tool?: unknown; failed: string | null }[] = []; const unused: string[] = [];
  for (const row of db.prepare("SELECT detail,executed_at,exec_result FROM approvals WHERE ticket_id=? AND action='worker_permission' AND status='approved' ORDER BY rowid").all(ticket.id) as { detail: string; executed_at: string | null; exec_result: string | null }[]) {
    let detail: { action?: string; tool?: unknown } = {};
    try { detail = JSON.parse(row.detail) as typeof detail; } catch { /* 读不出动作也要挡住。 */ }
    const action = String(detail.action ?? ''); const tool = detail.tool;
    const result = ((): { ok?: boolean | null; reason?: string; redo?: true } | null => {
      try { return row.exec_result ? JSON.parse(row.exec_result) as { ok?: boolean | null; reason?: string; redo?: true } : null; } catch { return { ok: false, reason: '执行结果读不出' }; }
    })();
    if (row.executed_at && result?.ok === true) {
      executed.add(action); done.push(typeof tool === 'string' ? tool : actionLabel(action));
      // 同一个外部工具后来又批了一次、做成了，前面没做成的那次就不再挡。
      if (typeof tool === 'string') approvedOpen = approvedOpen.filter(o => o.tool !== tool);
    }
    // 没发出去、放行工人再做一次的：他没再做就随票作废，不留主人在那里等。
    else if (result?.redo) unused.push(String(tool));
    else approvedOpen.push({ action, tool, failed: result?.ok === false ? result.reason ?? '执行失败' : null });
  }
  for (let i = needs.length - 1; i >= 0; i--) if (executed.has(needs[i] as string)) needs.splice(i, 1);
  // 推送被禁止：这一项不再挡完成（以前批过没推成的也一样），由汇报告诉主人没推。
  const pushHeld = needs.includes('push') && pushDenied(run);
  if (pushHeld) { needs.splice(needs.indexOf('push'), 1); approvedOpen = approvedOpen.filter(o => o.action !== 'push' || o.failed === null); }
  const saved = db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='refs_snapshot' ORDER BY id DESC LIMIT 1").get(a.id) as { payload: string } | undefined;
  const repo = (JSON.parse(ticket.mandate) as { repo: string | null }).repo;
  // 只信 core 账本的精确归属；保留已结束票的会话，避免其在本票期间结束又被算作漂移。
  const sessions = db.prepare('SELECT DISTINCT s.branch,s.cwd,json_extract(t.mandate,\'$.repo\') AS repo FROM sessions s JOIN assignments a ON a.session_id=s.id JOIN tickets t ON t.id=a.ticket_id WHERE t.id<>?').all(ticket.id) as { branch: string | null; cwd: string | null; repo: string }[];
  const others = repo === null ? [] : sessions.filter(other => {
    // 仓库路径已经不在的，不算同一个仓库。
    try { return realpathSync(other.repo) === realpathSync(repo); } catch { return false; }
  });
  // core 自己推成并核实过的远端跟踪分支（refs/remotes/<远端>/<分支>）不算漂移；只认 sha 对得上的那一条。
  const pushedRefs = new Set((db.prepare("SELECT e.payload FROM worker_events e JOIN assignments x ON x.id=e.assignment_id WHERE x.ticket_id=? AND e.kind='core_push'").all(ticket.id) as { payload: string }[]).flatMap(({ payload }) => {
    // 读不出的推送记录不当作推过。
    try { const p = JSON.parse(payload) as CorePushEvidence; return p.pushed && p.verified && p.ref.startsWith('refs/heads/') ? [`refs/remotes/${p.remote}/${p.ref.slice('refs/heads/'.length)} ${p.sha}`] : []; } catch { return []; }
  }));
  let drift: Drift = []; let elsewhere: Drift = [];
  if (repo !== null) {
    touchedBy(run, a, repo);
    const failed = (error: unknown) => run.note('worker_refs_failed', error, { assignment_id: a.id });
    const changes = withoutFollowers(reconcileRefs(saved?.payload,repo,s.branch,s.cwd,failed)).filter(d => !pushedRefs.has(`${d.name} ${d.after}`));
    // 基线缺了、坏了或 git 读不出时只有一条说明，没有 ref 名，照旧停下。
    const rounds = saved && s.branch && changes.every(d => d.name.startsWith('refs/') || isAbsolute(d.name)) ? sameBaseline(run, a, saved.payload, `refs/heads/${s.branch}`, repo) : null;
    if (rounds) {
      drift = changes.filter(d => rounds.fresh.has(d.name)).map(d => ({ ...d, by: 'worker' as const }));
      elsewhere = changes.filter(d => !rounds.ever.has(d.name) && !ofOthers(d, others));
    } else drift = changes.filter(d => !ofOthers(d, others));
  }
  const pendingApproval = !!db.prepare("SELECT 1 FROM approvals WHERE ticket_id=? AND status='pending'").get(ticket.id);
  return { denied, pending, mandate, needs, attempted, drift, elsewhere, pendingApproval, approvedOpen, unused, done, pushHeld };
}
// 复用正常结束时 core 落盘的核实证据，不重跑工人或测试；缺证据按未核实处理。
export function savedEvidence(run: RunnerState, a: Assignment, ticket: Ticket): Evidence {
  const saved = run.options.ledger.db.prepare("SELECT body FROM inbound WHERE id=? AND source='worker'").get(`worker:${a.id}:final`) as { body: string } | undefined;
  const criteria = criteriaOf(ticket.mandate);
  return saved ? JSON.parse(saved.body) as Evidence : { criteria, verification: criteria.map(criterion => ({ criterion, status: 'skipped', reason: '核实证据缺失' })), test_output_tail: '', test_files_changed: [], git_status: '' };
}
// 结果事务和核实前共用同一判定；核实前传入正常结束后的 prospective completed 状态。
export function shouldNudgeQuestion(run: RunnerState, a: Assignment, lastMessage: string, unmarkedQuestion = looksLikeUnmarkedQuestion(lastMessage)): boolean {
  const ticket = run.tickets.get(a.ticket_id);
  if (a.status !== 'completed' || a.cancel_kind || !ticket || ticket.status === 'ended' || !run.tickets.session(a.session_id).external_id || !unmarkedQuestion) return false;
  if (run.options.ledger.db.prepare("SELECT 1 FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='question_nudge'").get(ticket.id)) return false;
  const { needs, drift, pendingApproval, approvedOpen } = completionBlockers(run, a,ticket);
  return !pendingApproval && !approvedOpen.length && !drift.length && !needs.length;
}
export function shouldForwardQuestion(run: RunnerState, a: Assignment, unmarkedQuestion: boolean): boolean {
  return a.status === 'completed' && !a.cancel_kind && unmarkedQuestion && !!run.options.ledger.db.prepare("SELECT 1 FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='question_nudge'").get(a.ticket_id);
}
