import { homedir } from 'node:os';
import type { Approver } from '../../agent/brain/types.ts';
import { extractCommand } from '../../policy/pdp.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { addApproval } from '../../ledger/inbox.ts';
import { steerFiles } from '../../ledger/steers.ts';
import { grantedReads } from '../access.ts';
import { waitPermission } from '../pending-permissions.ts';
import { newId } from '../../ledger/ids.ts';
import { classifyDenied, openPermissionPolicy, permissionPolicy, plainPermissionPolicy, type PermissionDecision } from '../permission-policy.ts';
import { POLICY_ACTIONS, type PermissionPolicy, type PolicyAction, type WorkerStart } from '@yuan/shared';
import type { RunnerState } from './state.ts';
import type { Workspace } from './prepare.ts';
/** 工人被拒的一次动作：记成已拒的权限请求（没有 action 字段，不算 Banz 拒的）。不出卡：主人在卡上放不了行，工人接着做别的、在汇报里写明。调用方开事务。 */
export function recordDenied(run: RunnerState, id: string, ticketId: string, detail: { request: unknown; reason: string; command?: string }): void {
  run.options.ledger.db.prepare('INSERT INTO approvals (id,ticket_id,action,detail,status,decided_at) VALUES (?,?,?,?,?,?)').run(newId('apr'), ticketId, 'worker_permission', JSON.stringify(detail), 'denied', new Date().toISOString());
  run.event(id, 'permission_denied', detail);
}
export const deniedByPolicy = (policy: PermissionPolicy, action: string): boolean =>
  (POLICY_ACTIONS as readonly string[]).includes(action) && policy.rules[action as PolicyAction] === 'deny';
/** 一轮派工的权限请求怎么判。 */
export function permissionHandler(run: RunnerState, turn: { id: string; ticketId: string; worker: string; native: { read: string[] } | undefined; externalTools: boolean; workspace: Workspace; /** 这一轮完了或停了就响：等批的卡靠它收走。 */ over?: AbortSignal }): WorkerStart['onPermission'] {
  const { id, native, over = new AbortController().signal } = turn; const t = run.tickets;
  const { floorAllowed, tier, cwd, target, plain } = turn.workspace; const open = tier === 'open';
  const granted = () => grantedReads(run.options.ledger, turn.ticketId, id, { home: run.options.env.HOME ?? homedir(), dataDir: run.options.dataDir });
  return async (request, initialized) => {
    if(t.assignment(id).status==='stop_requested')return {allow:false,reason:'任务已停止',cancelled:true};
    const policyNow = run.options.policy?.() ?? getPermissionPolicy(run.options.ledger);
    const said = initialized ? classifyDenied(request) : null;
    const byPolicy: PermissionDecision = !initialized ? { allow: false, reason: 'init 核验前拒绝权限请求' }
      : open ? openPermissionPolicy(request, policyNow, { cwd, home: run.options.env.HOME })
      : target ? permissionPolicy(request, target.worktree.cwd, run.options.workers.bash_allow, tier, turn.externalTools, native, policyNow, [...tier === 'sandbox' ? steerFiles(run.options.ledger, turn.ticketId) : [], ...granted()])
      : plainPermissionPolicy(request, { ...plain as NonNullable<typeof plain>, externalTools: turn.externalTools, native, policy: policyNow, given: granted() });
    // said 只是命令里的头一类：`git merge x && git push` 里后面那截被禁止的，也算整条被禁止。
    const off = byPolicy.effect === 'deny' || (said !== null && deniedByPolicy(policyNow, said));
    const decision = said && floorAllowed.includes(said) && !off ? { allow: true, reason: '主人说了要做' } : byPolicy;
    const action = initialized && !decision.allow ? classifyDenied(request) : null;
    // 统一 PDP 的交互确认类（rm/delete、sudo/privilege、strict 档写入）：弹 [拒]/[批] 卡，聊天和看板都可批。
    const interactiveAsk = initialized && !decision.allow && decision.effect === 'ask' && !action;
    if (interactiveAsk && run.options.approve) {
      const call = (request as { toolCall?: { name?: string; title?: string; rawInput?: Record<string, unknown> } })?.toolCall;
      const detail = extractCommand(call?.rawInput) ?? JSON.stringify(call?.rawInput ?? {});
      const lastIn = run.options.ledger.db.prepare("SELECT via FROM inbound WHERE source = 'chat' ORDER BY rowid DESC LIMIT 1").get() as { via: string | null } | undefined;
      const channel = (lastIn?.via ?? 'web') as Parameters<Approver>[0]['channel'];
      const answer = await run.options.approve({ brain: turn.worker, channel, turnId: null, ticketId: turn.ticketId, tool: call?.name ?? call?.title ?? 'Bash', detail }, over);
      if (over.aborted) return { allow: false, reason: answer.reason, cancelled: true };
      if (answer.allow) return { allow: true, reason: answer.reason };
      run.options.ledger.db.transaction(() => recordDenied(run, id, turn.ticketId, { request, reason: answer.reason }))();
      return { allow: false, reason: answer.reason };
    }
    // open 档地板动作不出卡、不挂起：拒掉记一笔，工人接着做别的（做完走推送/动作卡）。
    // 主人设成「禁止」的也不出卡：卡上能点批准，就不是禁止了。
    if(action && action !== 'credentials' && !open && !off) {
      const approval=run.options.ledger.db.transaction(()=>addApproval(run.options.ledger,turn.ticketId,'worker_permission',{assignment_id:id,request,action,reason:decision.reason}))();
      run.event(id,'permission_pending',{approval_id:approval,action,request}); run.update(turn.ticketId);
      return waitPermission(run.options.ledger,approval);
    }
    if (!decision.allow) run.options.ledger.db.transaction(() => recordDenied(run, id, turn.ticketId, { request, reason: decision.reason }))();
    return decision;
  };
}
