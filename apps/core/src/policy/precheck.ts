import { resolve } from 'node:path';
import { ACTION_CATEGORIES, COMPLETION_CRITERIA, actionLabel, type CompletionCriterion, type ActionCategory } from '@yuan/shared';
import { repoPush, repoTestCommand, repoTestExemption, type WorkersRegistry } from '../workers/registry.ts';
import { forbidden, inside, prospectiveRealpath } from '../workers/permission-policy.ts';
import { validateRepo } from '../workers/worktree.ts';
import type { Ledger } from '../ledger/db.ts';
import { dayLimitReason } from '../settings/usage.ts';
/** asked：dispatch_task 已核实 Banz 这次亲口说了要做（policy/asked.ts）。 */
type Input = { worker: string; repo?: string; paths?: string[]; actions?: string[]; completion?: string[]; asked?: boolean };
export type PrecheckResult = { ok: true; repo: string | null; paths: string[]; actions: ActionCategory[]; needsApproval: ActionCategory[]; preapproved?: ActionCategory[]; pushRemote?: string; floorAllowed?: ActionCategory[]; completion: CompletionCriterion[]; testsNotRun?: true; testsExemptReason?: string } | { ok: false; code: 'tests_exempt' | 'completion_unknown' | 'test_command_missing' | 'worker_unknown' | 'day_limit' | 'month_limit' | 'repo_rejected' | 'path_outside_repo' | 'path_protected' | 'action_unknown' | 'action_forbidden' | 'repo_only'; reason: string };
// policy.yaml 要到 M5 实现；v0 内置表来自 SPEC 5.7，不从模型或任务内容获取规则。
const ask: readonly ActionCategory[] = ['push','merge','publish','deploy','external_send','spend'];
// 主人明说了的这几类，工人当场就能做（命令垫片放行）；推送仍由 core 做完核实后推。
const SAID: readonly ActionCategory[] = ['merge', 'publish', 'deploy', 'external_send'];
const denied: Partial<Record<ActionCategory, string>> = { credentials: '凭据只能由主人自己处理', rewrite_memory: '原始流水与记忆历史只能经忘掉流程处理' };
export function precheck(input: Input, workers: WorkersRegistry, day?: { ledger: Ledger; timezone: string; monthFull?: number | null }): PrecheckResult {
  const full = day && dayLimitReason(day.ledger, day.timezone);
  if (full) return { ok: false, code: 'day_limit', reason: full };
  if (!Object.hasOwn(workers.workers, input.worker)) return { ok: false, code: 'worker_unknown', reason: '没有这个工人：模型页没连这家或停用了' };
  if (workers.workers[input.worker]?.adapter === 'yuan-agent' && typeof day?.monthFull === 'number') return { ok: false, code: 'month_limit', reason: `这个月花到了你设的上限（$${day.monthFull}），走 API 的工人先不派。要接着做，去设置里把上限调高，或者换个订阅的工人。` };
  if (input.repo === undefined) return plainPrecheck(input);
  let repo: string;
  try { repo = validateRepo(input.repo); } catch (error) { return { ok: false, code: 'repo_rejected', reason: error instanceof Error ? error.message : String(error) }; }
  const paths: string[] = [];
  for (const path of input.paths ?? []) {
    let real: string;
    try { real = prospectiveRealpath(resolve(repo, path)); } catch { return { ok: false, code: 'path_outside_repo', reason: `路径无法安全解析：${path}` }; }
    if (!inside(repo, real)) return { ok: false, code: 'path_outside_repo', reason: `路径不在 repo 内：${path}` };
    paths.push(real);
  }
  if ((input.paths ?? []).some((path) => forbidden(path) || forbidden(resolve(repo, path))) || paths.some(forbidden)) return { ok: false, code: 'path_protected', reason: '路径受保护：不能访问 .git、.claude、.mcp.json' };
  const declared = checkActions(input.actions ?? []);
  if (!Array.isArray(declared)) return declared;
  const requested = input.completion ?? [];
  if (requested.some((c) => !(COMPLETION_CRITERIA as readonly string[]).includes(c))) return { ok: false, code: 'completion_unknown', reason: `未知完成标准，只能选 ${COMPLETION_CRITERIA.join('、')}` };
  const exempt = repoTestExemption(workers,repo);
  if (exempt !== undefined && requested.includes('tests_pass')) return { ok: false, code: 'tests_exempt', reason: `该 repo 在 workers.yaml 的 repo_test_exempt 显式豁免了测试：${exempt}` };
  const configured = exempt === undefined && !!repoTestCommand(workers,repo);
  if (exempt === undefined && !configured && requested.includes('tests_pass')) return { ok: false, code: 'test_command_missing', reason: '请去 workers.yaml 的 repo_test_commands 配置该 repo 的测试命令，或不点名 tests_pass' };
  // 配置里的 tests_pass 是旧写法的「要测试」，读成 tests_prove；全量只在派工时点名才跑。
  const criteria = new Set([...workers.completion.default_code_criteria.map((c) => c === 'tests_pass' ? 'tests_prove' : c),...requested]);
  // 豁免了测试的仓库没有测试可证明，只核实提交和工作区。
  const completion = COMPLETION_CRITERIA.filter((c) => criteria.has(c) && !(c === 'tests_prove' && exempt !== undefined));
  const { needsApproval, floorAllowed } = approvals(declared, input.asked === true);
  // 声明了 push 且 repo 标了预批或主人明说了：仍算要审批的动作，只是核实通过后由 core 自动批、自动推（ADR-040）。
  const push = needsApproval.includes('push') ? repoPush(workers, repo) : null;
  return { ok: true, repo, paths, actions: declared, completion, needsApproval, ...((push?.preapprove || (push && input.asked)) && { preapproved: ['push' as const], pushRemote: push.remote }), ...(floorAllowed.length && { floorAllowed }), ...(!configured && { testsNotRun: true as const }), ...(exempt !== undefined && { testsExemptReason: exempt }) };
}
function checkActions(actions: string[]): ActionCategory[] | Extract<PrecheckResult, { ok: false }> {
  for (const action of actions) if (!(ACTION_CATEGORIES as readonly string[]).includes(action)) return { ok: false, code: 'action_unknown', reason: `未知动作类别：${action}` };
  const declared = actions as ActionCategory[];
  for (const action of declared) if (denied[action]) return { ok: false, code: 'action_forbidden', reason: `禁止动作 ${actionLabel(action)}：${denied[action]}` };
  return declared;
}
// 没仓库的任务：没有路径边界、提交和测试可言，只查动作类别；地板动作照旧进审批。
function plainPrecheck(input: Input): PrecheckResult {
  if (input.paths?.length || input.completion?.length) return { ok: false, code: 'repo_only', reason: 'paths、completion 只用于有仓库的任务' };
  const declared = checkActions(input.actions ?? []);
  if (!Array.isArray(declared)) return declared;
  const { needsApproval, floorAllowed } = approvals(declared, input.asked === true);
  return { ok: true, repo: null, paths: [], actions: declared, completion: [], needsApproval, ...(floorAllowed.length && { floorAllowed }) };
}
function approvals(declared: ActionCategory[], asked: boolean): { needsApproval: ActionCategory[]; floorAllowed: ActionCategory[] } {
  const floorAllowed = asked ? [...new Set(declared.filter((action) => SAID.includes(action)))] : [];
  return { needsApproval: [...new Set(declared.filter((action) => ask.includes(action) && !floorAllowed.includes(action)))], floorAllowed };
}
