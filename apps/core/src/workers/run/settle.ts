import type { Assignment, DeliveryCheck, Ticket, WorkerHandle } from '@yuan/shared';
import { parseWorkerQuestion } from '../../ledger/delegations.ts';
import { recoverAssignment, confirmProcessExit } from '../../ledger/reconcile.ts';
import { stopStatus } from '../../ledger/assignments.ts';
import { WorkerSafetyError, WorkerUpstreamError } from '../acp-adapter.ts';
import { WorkerQuotaError } from '../quota.ts';
import { buildWorkerEnv, resolveExecutable } from '../env.ts';
import { takeFloorLog } from '../floor-shims.ts';
import { git } from '../worktree.ts';
import { homedir } from 'node:os';
import { prepareTicketTmp, workerEnvironment, resolveSandbox, srtSettings } from '../sandbox.ts';
import { criteriaOf, levelChecks, verifyCompletion } from '../completion.ts';
import { levelFloors } from '../verify-level.ts';
import { runSandboxedTest } from '../srt.ts';
import { allowTestEditsOf, checksOf, verify } from '../../verify/index.ts';
import { checkDelivery } from '../../verify/delivery.ts';
import { judgeTestEdits } from '../../verify/test-edits.ts';
import { memoryModelReady } from '../../memory/llm.ts';
import { repoTestCommand, type WorkersRegistry } from '../registry.ts';
import { accessLine } from '../access.ts';
import { looksLikeUnmarkedQuestion } from '../question.ts';
import { logMemory } from '../../log.ts';
import { SYSTEM_TIMEZONE } from '../../config.ts';
import type { ToolGrant } from '../worker-tools.ts';
import { shouldForwardQuestion, shouldNudgeQuestion, type Evidence } from './completion-gate.ts';
import { markedDeliverables, withoutNotes } from '../deliverables.ts';
import { finish, handedIn, report } from './report.ts';
import { dbSteersPending } from './steer.ts';
import { recordDenied } from './permissions.ts';
import { shimPath } from './open-env.ts';
import type { RunnerState } from './state.ts';
import type { Workspace } from './prepare.ts';
/** 起好的工人这一轮怎么收尾：记账、核实、结束派工；返回的 Promise 不会 reject。 */
export function watchTurn(run: RunnerState, handle: WorkerHandle, turn: { id: string; ticket: Ticket; worker: WorkersRegistry['workers'][string]; workspace: Workspace; grant: ToolGrant | null }): Promise<void> {
  const { id, ticket, worker, grant } = turn; const t = run.tickets;
  const { target, tier, floorLog } = turn.workspace; const open = tier === 'open';
  let a: Assignment;
  return handle.result.then(async (result) => {
    if (run.closing) return;
    a = t.assignment(id);
    // 垫片在工人进程里拦下的命令，这一轮结束时照权限拒绝记账：完成判断、推送卡和汇报看的是同一批记录。
    const hits = open ? takeFloorLog(floorLog) : [];
    if (hits.length) run.options.ledger.db.transaction(() => { for (const hit of hits) recordDenied(run, id, ticket.id, { request: hit.request, reason: '命令垫片拦下', command: hit.command }); })();
    if(a.cancel_kind==='steer' && a.status!=='stop_requested'){
      run.options.ledger.db.prepare("UPDATE assignments SET status=?,ended_at=? WHERE id=?").run(['cancelled','end_turn'].includes(result.stopReason)?'completed':'unknown',new Date().toISOString(),id);
      run.event(id,'steer_cancel_result',{stopReason:result.stopReason});return;
    }
    if(a.status!=='stop_requested' && dbSteersPending(run.options.ledger,a.id)){
      run.options.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(new Date().toISOString(),id);return;
    }
    // 第 353 条：Codex 没给 decline 时只能选 cancel 拒绝，本轮会以 cancelled 结束；这不是 Banz 停止，按正常结束处理，走核验和一次追问。
    if (worker.adapter === 'codex-acp' && result.stopReason === 'cancelled' && a.status !== 'stop_requested' && !a.cancel_kind
      && run.options.ledger.db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='permission_denied' LIMIT 1").get(id)) {
      run.event(id, 'reject_abort', { stopReason: result.stopReason });
      result = { ...result, stopReason: 'end_turn' };
    }
    const lastMessage = parseWorkerQuestion(result.lastMessage) || accessLine(run.options.ledger, ticket.id, result.lastMessage) !== null ? result.lastMessage : result.rawLastMessage ?? result.lastMessage;
    const unmarkedQuestion = result.hasUnmarkedQuestion ?? looksLikeUnmarkedQuestion(lastMessage);
    let evidence: Evidence | undefined;
    const handedOver = a.status !== 'stop_requested' && stopStatus(result.stopReason) === 'completed' && !parseWorkerQuestion(lastMessage) && accessLine(run.options.ledger, ticket.id, lastMessage) === null && !shouldNudgeQuestion(run, { ...a, status: 'completed' },lastMessage,unmarkedQuestion) && !shouldForwardQuestion(run, { ...a, status: 'completed' },unmarkedQuestion);
    if (target && handedOver) {
      const { repo, worktree } = target;
      const controller = new AbortController(); run.verifying.set(id,controller); run.event(id, 'verifying', {});
      try {
        const session = t.session(a.session_id);
        // 仓库测试命令和验收命令走同一个沙盒、同一份环境；open 档直接跑，PATH 带垫片。
        const sandboxed = (command: string, cwd: string, timeoutMs?: number, tailBytes?: number) => {
          const tmp = prepareTicketTmp(ticket.id);
          const rules = open ? null : resolveSandbox({ repo, worktree: worktree.cwd, tmp, branch: worktree.branch, home: run.options.env.HOME ?? homedir(), dataDir: run.options.dataDir });
          // 第 357 条：Codex 工人的 executable 是 bundled，不是路径；跑测试只要通用环境，不带 Claude Code 的可执行路径。
          const baseEnv = buildWorkerEnv(run.options.env,worker.adapter === 'claude-agent-acp' ? resolveExecutable(worker.executable,run.options.env) : process.execPath);
          if (worker.adapter !== 'claude-agent-acp') delete baseEnv.CLAUDE_CODE_EXECUTABLE;
          const env = { ...baseEnv, ...workerEnvironment(tmp,run.options.identity ?? { name: 'YUAN Worker', email: 'yuan-worker@localhost' }, open ? run.options.env.HOME ?? homedir() : undefined), ...(open && { PATH: shimPath(run) }) };
          return (run.options.runTest ?? runSandboxedTest)({ command, cwd, ...(rules && { settings: srtSettings(rules) }), env: env as Record<string,string>, signal: controller.signal, ticketId: ticket.id, dataDir: run.options.dataDir, ...(timeoutMs && { timeoutMs }), ...(tailBytes && { tailBytes }) });
        };
        const coordinated = !!(JSON.parse(ticket.mandate) as { deliveryCriteria?: string }).deliveryCriteria;
        const head = coordinated ? git(worktree.cwd, ['rev-parse','HEAD']) : null;
        const completion = await verifyCompletion({ criteria: criteriaOf(ticket.mandate), floors: levelFloors(ticket.mandate), cwd: session.cwd, baseline: session.baseline, branch: session.branch, ignore: run.options.workers.completion.ignore, signal: controller.signal, testCommand: repoTestCommand(run.options.workers,repo), failed: (error) => run.note('worker_verify_failed', error, { assignment_id: id }),
          run: (command, timeoutMs, tailBytes) => sandboxed(command, worktree.cwd, timeoutMs, tailBytes).catch((error: unknown) => { run.note('worker_test_failed', error, { assignment_id: id }); throw error; }) });
        const row = run.options.ledger.db.prepare('SELECT mandate,acceptance FROM tickets WHERE id=?').get(ticket.id) as { mandate: string; acceptance: string | null };
        const { config, env, runSecurity, ledger, dataDir } = run.options;
        const deps = config && { ledger, dataDir, config, env, ...(runSecurity && { runSecurity }), signal: controller.signal };
        const ready = deps && await memoryModelReady(deps);
        evidence = await verify({ checks: levelChecks(completion, checksOf(row), worktree.cwd, repoTestCommand(run.options.workers,repo)), evidence: completion, cwd: worktree.cwd, baseline: worktree.baseline, allowTestEdits: allowTestEditsOf(row.mandate), run: async (command, cwd) => {
          const r = await sandboxed(command, cwd);
          return { exit: r.exitCode, tail: r.result === 'sandbox_error' ? `sandbox_error：${r.outputTail}` : r.outputTail, timedOut: r.result === 'timeout' };
        }, ...(deps && ready && { judgeTestEdits: (files: string[]) => judgeTestEdits(deps, { ticketId: ticket.id, cwd: worktree.cwd, baseline: worktree.baseline, files })
          .catch((error: unknown) => { run.note('test_edits_failed', error, { assignment_id: id }); throw error; }) }) });
        run.event(id, 'verify', head && git(worktree.cwd, ['rev-parse','HEAD']) === head ? { ...evidence, head } : evidence);
      } finally { run.verifying.delete(id); }
    }
    const handed = handedOver ? handedIn(run, ticket, id, lastMessage) : null;
    if (handed) {
      const controller = new AbortController(); run.verifying.set(id,controller); run.event(id, 'verifying', {});
      try {
        const marked = markedDeliverables(handed.lastMessage);
        const reported = (run.options.ledger.db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='delivery_check' ORDER BY e.id").all(ticket.id) as { payload: string }[]).flatMap((r) => (JSON.parse(r.payload) as { checks: DeliveryCheck[] }).checks);
        const checks = await (run.options.checkDelivery ?? checkDelivery)({ ...handed, lastMessage: withoutNotes(handed.lastMessage), ...(marked && { marked }), reported, signal: controller.signal, failed: (type, error) => run.note(type, error, { assignment_id: id }) });
        // 交代一起存：催着改的那一轮没做成时，拿这一份来交。
        run.event(id, 'delivery_check', { checks, said: handed.lastMessage });
      } catch (error) {
        // 查不成就照没查过交活；补话和停止打断的不算出错。
        if (!controller.signal.aborted) run.note('delivery_check_failed', error, { assignment_id: id });
      } finally { run.verifying.delete(id); }
    }
    if (run.closing) return;
    a = t.assignment(id);
    if(a.cancel_kind==='steer'&&a.status!=='stop_requested'){run.options.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE id=?").run(new Date().toISOString(),id);return;}
    finish(run, id,a.status === 'stop_requested' ? 'stopped' : stopStatus(result.stopReason),result.stopReason,lastMessage,evidence,unmarkedQuestion);
  }, (error: unknown) => {
    if (run.closing) return;
    if(t.assignment(id).cancel_kind==='steer' && t.assignment(id).status!=='stop_requested'){run.options.ledger.db.prepare("UPDATE assignments SET status='unknown',ended_at=? WHERE id=?").run(new Date().toISOString(),id);return;}
    if (error instanceof WorkerQuotaError && t.assignment(id).status !== 'stop_requested') {
      run.options.ledger.db.transaction(() => {
        run.event(id, 'worker_quota', error.quota);
        finish(run, id, 'completed', error.quota.message, error.quota.raw);
      })();
    } else if (error instanceof WorkerSafetyError) finish(run, id, 'failed', error.message);
    else if (t.assignment(id).status === 'stop_requested') {
      if ((run.options.confirmExit ?? confirmProcessExit)(t.assignment(id), false)) finish(run, id, 'stopped', '已确认工人退出');
    } else {
      // 真实报错留一行：不然账本里只剩「连接中断」，额度、崩溃分不出来。
      run.event(id, 'worker_error', { error: error instanceof Error ? error.message : String(error), ...(error instanceof WorkerUpstreamError && { upstream: true }) });
      run.options.ledger.db.transaction(() => recoverAssignment(t, id, (of, text) => report(run, of, text)))(); run.update(ticket.id); run.options.wakeEffects();
    }
  }).catch((error: unknown) => {
    // 收尾这一拍的兜底：不让一个派工的错带崩 core，记日志并在看板出卡，状态留给 Banz 看。
    const text = error instanceof Error ? error.message : String(error);
    logMemory(run.options.dataDir, run.options.config?.timezone ?? SYSTEM_TIMEZONE, { type: 'worker_finish_failed', assignment_id: id, ticket_id: ticket.id, error: text });
    run.options.ledger.db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)")
      .run(`worker-finish:${id}`, ticket.id, JSON.stringify({ type: 'worker_finish_failed', assignment_id: id, title: '工人收尾出错', text: `工人这一轮没能收尾，状态未确认：${text}` }), new Date().toISOString());
    run.update(ticket.id);
  }).finally(() => { grant?.close(); run.active.delete(id); run.finishing.delete(id); });
}
