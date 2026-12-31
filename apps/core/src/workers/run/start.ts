import { ticketTransition } from '../../ledger/tickets.ts';
import { recoverAssignment, retryStart, upstreamDown } from '../../ledger/reconcile.ts';
import { EffectDeferred } from '../../ledger/effects.ts';
import { dirBusyWith, steerFiles } from '../../ledger/steers.ts';
import { liveGrants, useOnceGrants } from '../../ledger/task-grants.ts';
import { grantedReads } from '../access.ts';
import { allowReadFiles } from '../sandbox.ts';
import { webTools } from '../../agent/hands/web.ts';
import { WorkerResumeError, WorkerSafetyError } from '../acp-adapter.ts';
import { CODEX_BUNDLED } from '../codex.ts';
import { namedPick, workerPick } from '../status.ts';
import type { QuotaReading } from '../quota.ts';
import { chooseApiModel } from '../../agent/brain/api-models.ts';
import { addWorkerUsage, quotaSample, type WorkerUsage } from '../../metrics/calls.ts';
import { monthOf } from '../../metrics/month.ts';
import { resolveExecutable } from '../env.ts';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import type { ToolGrant } from '../worker-tools.ts';
import { workerProfile } from '../profile.ts';
import { cancel } from './cancel.ts';
import { listenChoices } from './choices.ts';
import { permissionHandler } from './permissions.ts';
import { prepareWorkspace } from './prepare.ts';
import { composePrompt, promptNotes } from './prompt.ts';
import { finish, report } from './report.ts';
import { watchTurn } from './settle.ts';
import { adoptSteers } from './steer.ts';
import type { RunnerState } from './state.ts';
export async function start(run: RunnerState, id: string, resume: boolean): Promise<string> {
  const t = run.tickets; const a = t.assignment(id); const s = t.session(a.session_id);
  if (['completed','failed','stopped'].includes(a.status)) return 'Assignment 已结束';
  if (a.status === 'stop_requested') { await cancel(run, id); return '已请求停止'; }
  if (a.status === 'running' || a.status === 'unknown' || (a.status === 'starting' && s.external_id)) {
    run.options.ledger.db.transaction(() => recoverAssignment(t, id, (of, text) => report(run, of, text)))(); run.options.wakeEffects(); return '已有 Session，走恢复流程';
  }
  if (resume && !s.external_id) { finish(run, id, 'failed', '没有 external_id，不能续跑'); return '无法续跑'; }
  if (run.closing) throw new Error('core 正在退出');
  if (a.status === 'queued') {
    // 同一个文件夹里一次只让一张票写；补话、继续、额度到点、催改、新派都从这里起步。
    const other = dirBusyWith(run.options.ledger, a.ticket_id);
    if (other !== undefined) throw new EffectDeferred(`等「${other}」做完再接着改`, 2000);
    t.transition(id, 'starting');
  }
  run.update(a.ticket_id);
  const ticket = t.get(a.ticket_id); if (!ticket) throw new Error('任务不存在');
  const worker = run.options.workers.workers[a.worker]; if (!worker) { finish(run, id, 'failed', '这个工人已经不在了（模型页断开或停用了这家）'); return '工人已经不在了'; }
  const home = run.options.env.HOME ?? homedir();
  // 原生档的技能、插件带着脚本和参考文件：沙盒里的命令和 Read/Glob/Grep 都要读得到，同一份目录。
  const native = worker.adapter === 'claude-agent-acp' && workerProfile(run.options.ledger, a.worker) === 'native' ? { read: [join(home, '.claude/skills'), join(home, '.claude/plugins')] } : undefined;
  let grant: ToolGrant | null = null;
  let prepared = false;
  const over = new AbortController();
  try {
    const nudgeEffect = run.options.ledger.db.prepare("SELECT payload FROM effects WHERE kind='resume' AND json_extract(payload,'$.assignmentId')=? AND json_extract(payload,'$.nudge')=1").get(id) as { payload: string } | undefined;
    const workspace = prepareWorkspace(run, { id, ticket, session: s, worker, home, native, nudgeEffect });
    const { cwd, tmp, env, sandbox, allow, floorAllowed } = workspace;
    // 子 agent 没有自带的搜索和读网页，每轮都开口给它 core 的那两样；别的工人用自己的，有白名单才开口。
    const config = run.options.config; const runSecurity = run.options.runSecurity;
    const web = worker.adapter === 'yuan-agent' && config ? (signal: AbortSignal) => webTools({ config, runSecurity, turn: { signal } }) : undefined;
    // 主人给这张票单独放开的：工具随这一轮的口子开，路径进沙盒；工人起来之后改不了，所以批了要重起一轮。
    const extra = liveGrants(run.options.ledger, ticket.id, id);
    const tools = [...new Set([...allow ?? [], ...extra.flatMap((g) => g.target.can === 'tool' ? [g.target.tool] : [])])];
    const reads = grantedReads(run.options.ledger, ticket.id, id, { home, dataDir: run.options.dataDir }, true);
    if (tools.length || web) grant = await run.tools.open({ ticketId: ticket.id, assignmentId: id, tmp, allow: tools, own: allow ?? [], web, said: floorAllowed });
    const notes = promptNotes(run, { grant, allow: tools, floorAllowed, native, nudgeEffect, extra, reads, tier: workspace.tier, plain: workspace.plain !== null });
    // worktree、沙盒、工具口都备好了；下面只拼 prompt 再起工人。
    prepared = true;
    const { steerRows, prompt } = composePrompt(run, { id, ticket, resume, worker, workspace, nudgeEffect, notes });
    // 补话带的文件在 worktree 外。放在拼 prompt 之后取：等工具口那会儿记下、已经进了 prompt 的补话也在里面。
    if (workspace.target && sandbox && workspace.tier === 'sandbox') allowReadFiles(sandbox, steerFiles(run.options.ledger, ticket.id), worker.adapter !== 'claude-agent-acp');
    if (sandbox) allowReadFiles(sandbox, reads.map((p) => p.endsWith(sep) ? p.slice(0, -1) : p), worker.adapter !== 'claude-agent-acp');
    let sawTurnEvent=false;
    const named = namedPick(run.options.ledger, run.options.workers.workers, ticket, a.worker);
    const pick = worker.adapter === 'yuan-agent' ? { model: named.model ?? worker.model ?? null, effort: named.effort ?? null } : workerPick(run.options.ledger, worker, named);
    // 没挑型号的 Claude Code 续跑时，claude-agent-acp 会去读主人全局设置里的型号切过去（新开时不读）：半路换型号，那个型号没额度就接不下去。用这个会话开头那轮的，被切走过的也回得来。
    if (resume && !pick.model && worker.adapter === 'claude-agent-acp') pick.model = (run.options.ledger.db.prepare("SELECT json_extract(e.payload,'$.model') AS model FROM worker_events e JOIN assignments x ON x.id=e.assignment_id WHERE x.session_id=? AND e.kind='init_verified' ORDER BY e.id LIMIT 1").get(s.id) as { model: string | null } | undefined)?.model ?? null;
    // 自带工人花的是 API 密钥的钱：记在哪家哪个型号头上，和起它时挑的是同一个。
    const billed = worker.adapter === 'yuan-agent' ? chooseApiModel(run.options.apiModels?.() ?? [], pick.model)?.spec : undefined;
    const executable = worker.adapter === 'claude-agent-acp' ? resolveExecutable(worker.executable, run.options.env) : worker.adapter === 'acp' ? worker.executable : CODEX_BUNDLED;
    const choices = listenChoices(run, id);
    const handle = await run.options.adapter.start({ adapter: worker.adapter, cwd, sandbox, env, executable, ...(worker.agent && { agent: worker.agent }),
      model: pick.model, effort: pick.effort, prompt,
      ...(resume && s.external_id ? { externalId: s.external_id } : {}),
      ...(grant && { tools: { socket: grant.socket, token: grant.token } }),
      ...(native && { profile: 'native' as const }),
      onSpawn: (pid, command) => { run.options.ledger.db.prepare('UPDATE assignments SET pid=?,process_command=?,started_at=? WHERE id=?').run(pid, command, new Date().toISOString(), id); },
      onProcessGroup: pgid => { run.options.ledger.db.prepare('UPDATE assignments SET process_group_id=? WHERE id=?').run(pgid, id); },
      onSession: (externalId) => { run.options.ledger.db.prepare('UPDATE sessions SET external_id=? WHERE id=?').run(externalId, s.id); },
      onEvent: (kind, payload) => {
        // 额度读数只进 quota_samples，不进事件流和看板。
        if (kind === 'quota') { for (const q of payload as QuotaReading[]) quotaSample(run.options.ledger, { who: a.worker, ...q, ref: ticket.id }); return; }
        if (kind === 'usage' && typeof (payload as Partial<WorkerUsage>).input === 'number') addWorkerUsage(run.options.ledger, ticket.id, payload as WorkerUsage,
          billed && config && { provider: billed.provider, model: billed.model, month: monthOf(new Date(), config.timezone) });
        const current = t.assignment(id);
        if (!['init_verified','init_rejected'].includes(kind)) { sawTurnEvent=true; adoptSteers(run, id); }
        if (kind === 'init_verified' && current.status === 'starting') {
          t.transition(id, 'running');
          const ticketNow = t.get(ticket.id); if (ticketNow?.status === 'open') { ticketTransition('open','running'); run.options.ledger.db.prepare("UPDATE tickets SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(), ticket.id); }
        }
        run.event(id, kind, payload);
        choices.hear(kind, payload);
      },
      onPermission: permissionHandler(run, { id, ticketId: ticket.id, worker: a.worker, native, externalTools: !!grant, workspace, over: over.signal }),
    });
    // 在 watchTurn 之前挂上：先说选择，再出这一轮的汇报。
    void handle.result.then(choices.end, choices.end);
    // 怎么错的由 watchTurn 记，这里只管收卡。
    void handle.result.catch(() => {}).then(() => over.abort());
    run.active.set(id, handle); useOnceGrants(run.options.ledger, ticket.id, id);
    if(steerRows.length){run.options.ledger.db.transaction(()=>{for(const row of steerRows)run.options.ledger.db.prepare("UPDATE steers SET status='delivered',delivered_at=? WHERE id=? AND status='recorded'").run(new Date().toISOString(),row.id);})();run.update(ticket.id);if(sawTurnEvent)adoptSteers(run, id);}
    if(t.get(ticket.id)?.status==='waiting_user')run.options.ledger.db.prepare("UPDATE tickets SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(),ticket.id);
    const watching = watchTurn(run, handle, { id, ticket, worker, workspace, grant });
    run.finishing.set(id,watching); run.update(ticket.id);
    return '已发 prompt';
  } catch (error) {
    grant?.close(); over.abort();
    if (error instanceof WorkerSafetyError) { finish(run, id, 'failed', error.message); return '安全核验失败，工人已终止'; }
    // 工人还没起就坏在准备上（比如 worktree 被切走了分支）：不是连接中断，走恢复只会原样再撞两次，还把原因换成「连接中断」。
    const reason = error instanceof Error ? error.message : String(error);
    if (!prepared && t.session(s.id).external_id) { finish(run, id, 'failed', reason); return '准备失败，工人没起'; }
    // 没有 Session 就交给 outbox 重试开工；有了绝不重新 new，接着原来的续。
    if (!t.session(s.id).external_id) throw error;
    // 起的时候被补充或停止打断：那一边会收尾。
    if (!['starting', 'running'].includes(t.assignment(id).status)) return '已被打断';
    const down = upstreamDown(t, ticket.id);
    run.event(id, 'worker_error', { error: reason, ...(down && { upstream: true }) });
    if (error instanceof WorkerResumeError && !down) { finish(run, id, 'failed', reason); return '接不上原来的会话'; }
    if (!run.options.ledger.db.transaction(() => retryStart(t, t.assignment(id), reason))()) { finish(run, id, 'failed', `工人没起来，重试 2 次还是不行：${reason}`); return '工人没起来'; }
    run.update(ticket.id); run.options.wakeEffects(); return '工人没起来，再试一次';
  }
}
