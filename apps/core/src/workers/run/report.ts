import { IMAGE, markedDeliverables, selectDeliverables, withoutNotes, workerNotes } from '../deliverables.ts';
import type { DeliveryCheck, PushTarget, TaskGrantDetail } from '@yuan/shared';
import { parseWorkerQuestion, stageDelegation, escalateDelegation } from '../../ledger/delegations.ts';
import type { Delegation } from '@yuan/shared';
import { addApproval, completionCard } from '../../ledger/inbox.ts';
import { isPausing, settlePaused, switchTarget } from '../../ledger/pause.ts';
import { recordReport, classifyReport } from '../../ledger/reports.ts';
import { deniedActions } from '../../ledger/approval-actions.ts';
import { workerClaim } from '../../ledger/worker-results.ts';
import { approvalApprovable, approvalHint, executorFor } from '../../ledger/approval-executors.ts';
import { pushTarget } from '../../ops/push.ts';
import { actionLabel, refsSentence, testsNotRunText } from '@yuan/shared';
import type { Ledger } from '../../ledger/db.ts';
import type { Ticket } from '@yuan/shared';
import { newId } from '../../ledger/ids.ts';
import { workerStatus, type WorkerContext } from '../status.ts';
import { assignmentQuota, workerQuotaCard } from '../../ledger/worker-quota.ts';
import type { classifyDenied } from '../permission-policy.ts';
import { git } from '../worktree.ts';
import { plainTaskDir, listArtifacts, type Artifact } from '../task-dir.ts';
import { criteriaOf, testFiles, preexistingTests, deniedForNudge } from '../completion.ts';
import { deliveryFaults, doubtLines } from '../../verify/index.ts';
import { pickDeliverables } from '../../verify/delivery.ts';
import { judgeDelivery } from '../../verify/judge.ts';
import { memoryModelReady } from '../../memory/llm.ts';
import { peersOf, usedModel } from '../peers.ts';
import { looseTier, repoPush, workerTier } from '../registry.ts';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { grantDetail } from '../../ledger/task-grants.ts';
import { requestSteer } from '../../ledger/steers.ts';
import { fileSha } from '../../ledger/kept.ts';
import { refsOf } from '../../ledger/refs.ts';
import { accessLine, checkAccess } from '../access.ts';
import { looksLikeUnmarkedQuestion } from '../question.ts';
import { markFile } from '../../feedback/index.ts';
import { logMemory } from '../../log.ts';
import { monthFull } from '../../metrics/month.ts';
import { completionBlockers, passed, reviewLines, shouldForwardQuestion, shouldNudgeQuestion, type Evidence } from './completion-gate.ts';
import { changedSince, handedByOthers, roundBaseline } from './round.ts';
import { choicesOf, forBot } from '../../ledger/worker-choices.ts';
import { samePath, shellPath } from '../../platform/paths.ts';
import { ticketTmpPath } from '../sandbox.ts';
import { keepPictures } from './pictures.ts';
import { dbSteersPending } from './steer.ts';
import type { RunnerState } from './state.ts';
function chunkText(ledger: Ledger, assignmentId: string): string {
  const chunks = ledger.db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='message_chunk' ORDER BY id DESC LIMIT 100").all(assignmentId) as { payload: string }[];
  return chunks.reverse().map(({ payload }) => { const p = JSON.parse(payload) as { content?: { text?: string } }; return p.content?.text ?? ''; }).join('').slice(-16000);
}
/** 没仓库的票被 core 查出毛病催着改时，催之前交的那一份；这之后又有新话（补充、代答、批权限）带给工人的不算，那已经是另一件事。 */
function beforeRedo(run: RunnerState, ticketId: string, assignmentId: string): { checks: DeliveryCheck[]; said: string } | undefined {
  const row = run.options.ledger.db.prepare(`SELECT c.payload FROM worker_events n JOIN assignments x ON x.id=n.assignment_id JOIN worker_events c ON c.assignment_id=x.id AND c.kind='delivery_check'
    WHERE x.ticket_id=? AND n.kind='nudge' AND x.rowid<(SELECT rowid FROM assignments WHERE id=?)
    AND NOT EXISTS (SELECT 1 FROM steers s JOIN assignments y ON y.id=s.assignment_id WHERE y.ticket_id=x.ticket_id AND y.rowid>x.rowid) ORDER BY c.id DESC LIMIT 1`).get(ticketId, assignmentId) as { payload: string } | undefined;
  return row && JSON.parse(row.payload) as { checks: DeliveryCheck[]; said: string };
}
/** 没仓库的票这一轮交了什么；有仓库的是 null。核实和汇报看同一份。催着改的那一轮没留话，就用催之前的交代。 */
export function handedIn(run: RunnerState, ticket: Ticket, assignmentId: string, lastMessage: string): { dir: string; artifacts: Artifact[]; lastMessage: string; /** 借来参考、却在这一轮里被改了的原件。 */ touched: string[] } | null {
  const dir = plainTaskDir(ticket.mandate);
  if (dir === null) return null;
  const refs = new Map(refsOf(ticket.mandate).flatMap((r) => r.files ?? []).map((f) => [f.from, f]));
  const handed = (files: Artifact[], said: string) => ({ dir, lastMessage: said, artifacts: files.filter((f) => !refs.has(f.path)), touched: files.flatMap((f) => {
    const ref = refs.get(f.path);
    return ref && fileSha(f.path) !== ref.sha256 ? [`参考用的「${ref.name}」在做这单期间被改了，没算进交付；取用时的那份在 ${ref.path}`] : [];
  }) });
  // 只交这一轮新建或改过的：开工前就在的文件、别的票的子目录都不算。
  const siblings = (run.options.ledger.db.prepare("SELECT DISTINCT json_extract(mandate,'$.task_dir') AS dir FROM tickets WHERE id<>? AND json_extract(mandate,'$.project_dir')=json_extract(?,'$.project_dir') AND json_extract(mandate,'$.task_dir')<>?").all(ticket.id, ticket.mandate, dir) as { dir: string }[]).map((r) => r.dir);
  const said = lastMessage.trim() ? lastMessage : beforeRedo(run, ticket.id, assignmentId)?.said || chunkText(run.options.ledger, assignmentId);
  const unreadable = (path: string, error: unknown) => run.note('artifact_dir_unreadable', error, { ticket_id: ticket.id, path });
  const baseline = roundBaseline(run.options.ledger, ticket);
  if (baseline) {
    // 工人点名要交的旧文件，这张票自己交过的才认。
    const marked = new Set((markedDeliverables(said) ?? []).map((p) => resolve(dir, shellPath(p))));
    const own = new Set(run.options.ledger.db.prepare('SELECT path FROM agent_files WHERE ticket_id=?').pluck().all(ticket.id) as string[]);
    const others = handedByOthers(run.options.ledger, ticket);
    const mine = (f: Artifact) => changedSince(baseline, f) && !(f.mtimeMs <= (others.get(f.path) ?? 0));
    return handed(listArtifacts(dir, { skip: siblings, unreadable }).filter((f) => mine(f) || (marked.has(f.path) && own.has(f.path))), said);
  }
  // 升级前开工的没记基线，按开票时间筛；新建的目录不筛：解压、cp -p 出来的文件带着旧的修改时间，也是这一单的成品。
  const m = JSON.parse(ticket.mandate) as { project_joined?: boolean; project_dir?: string };
  const joined = m.project_joined === true && m.project_dir === dir;
  return handed(listArtifacts(dir, { ...(joined && { since: Date.parse(ticket.created_at) }), skip: siblings, unreadable }), said);
}
// 预先授权要两头都对上：派活时记进任务授权，现在 workers.yaml 里仍是预批、远端没换。主人派活时明说了要推的，不再看 workers.yaml。
function preapprovedPush(run: RunnerState, ticket: Ticket): boolean {
  const m = JSON.parse(ticket.mandate) as { repo: string; preapproved?: string[]; push_remote?: string; asked?: string };
  if (!m.preapproved?.includes('push')) return false;
  if (m.asked) return true;
  const now = repoPush(run.options.workers, m.repo);
  return now.preapprove && now.remote === (m.push_remote ?? 'origin');
}
function workerContext(run: RunnerState): WorkerContext {
  const { ledger, env, config, apiModels = () => [] } = run.options;
  return { ledger, env, apiModels, catalogs: run.options.catalogs?.(), ...(config && { monthFull: () => monthFull(ledger, config) }) };
}
// 额度卡上能换给谁：只列此刻派得出去的（没登录、没装、也被挡住的不列），水平相近的在前，其余按模型页的先后。
function switchable(run: RunnerState, current: string, ticket: Ticket): string[] {
  const { workers } = run.options; const ctx = workerContext(run); const now = new Date();
  const free = Object.entries(workers.workers).filter(([name, w]) => name !== current && workerStatus(ctx, name, w, now).ok).map(([name]) => name);
  return [...new Set([...peersOf(ctx, workers, current, now, usedModel(ctx, workers, current, ticket)).map((p) => p.worker), ...free])];
}
/** 在跑的换人，停稳了还能不能换给他：主人点的名，额度用完也照换，真撞了停在额度卡上；没装、没登录的不换。 */
export function canSwitchTo(run: RunnerState, worker: string): boolean {
  const w = run.options.workers.workers[worker];
  return w !== undefined && workerStatus(workerContext(run), worker, w, new Date(), new Map()).ok;
}
function pendingHint(pending:{ action: string; detail: string; status: string }[]): string {
  // 读不出的审批按批不了算。
  const can = pending.filter(row => { try { return approvalApprovable({ action: row.action, status: 'pending' }, JSON.parse(row.detail)); } catch { return false; } });
  if (pending.length && can.length === pending.length) return '可以批准或拒绝';
  return can.length ? '部分可以批准，其余现在只能拒绝' : '现在只能拒绝，批准还没开放';
}
const tierOf = (run: RunnerState, ticket: Ticket) => plainTaskDir(ticket.mandate) === null ? workerTier(run.options.workers, (JSON.parse(ticket.mandate) as { repo: string }).repo) : looseTier(run.options.workers);
// 同一项已经在等主人的不再出第二张。
function askAccess(ledger: Ledger, ticketId: string, detail: TaskGrantDetail): void {
  const same = JSON.stringify([detail.grant, detail.scope]);
  const open = ledger.db.prepare("SELECT detail FROM approvals WHERE ticket_id=? AND action='task_grant' AND status='pending'").all(ticketId) as { detail: string }[];
  if (!open.some((row) => { const d = JSON.parse(row.detail) as TaskGrantDetail; return JSON.stringify([d.grant, d.scope]) === same; })) addApproval(ledger, ticketId, 'task_grant', detail);
}
export function report(run: RunnerState, assignmentId: string, text: string, lastMessage = '', eventKey = 'final', evidence?: Evidence, unmarkedQuestion = looksLikeUnmarkedQuestion(lastMessage)): void {
  const t = run.tickets; const a = t.assignment(assignmentId); const ticket = t.get(a.ticket_id); if (!ticket) throw new Error('任务不存在');
  const db = run.options.ledger.db; const id = `worker:${a.id}:${eventKey}`;
  let judge: { lastMessage: string; changes: string; deliverables?: Artifact[] } | null = null;
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM inbound WHERE id=?').get(id) || db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind IN ('nudge','question_nudge')").get(a.id)) return;
    if (dbSteersPending(run.options.ledger,a.id)) {
      if (ticket.status !== 'ended' && db.prepare("SELECT 1 FROM steers WHERE assignment_id=? AND status='recorded' AND op_id LIKE 'approval-reject:%'").get(a.id)) t.setState(ticket.id,'waiting_user',null);
      return;
    }
    const settlingRejection = eventKey.startsWith('approval-reject:') || eventKey.startsWith('approval-exec:');
    const s = t.session(a.session_id); let log = '无可验证 worktree'; let stat = '无可验证 worktree'; let uncommitted: string | null = null;
    if (s.cwd && s.baseline) {
      try { log = git(s.cwd, ['log', '--no-decorate', '--format=%h %s', '-20', `${s.baseline}..HEAD`, '--']); stat = git(s.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--stat', s.baseline, '--']); uncommitted = git(s.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--name-only', 'HEAD', '--']); } catch (error) { run.note('worker_git_facts_failed', error, { ticket_id: ticket.id }); log = 'git 事实读取失败'; stat = 'git 事实读取失败'; uncommitted = null; }
    }
    let changedTests = evidence?.test_files_changed ?? [];
    if (!evidence && s.cwd && s.baseline) { try { changedTests = testFiles(s.cwd,s.baseline); } catch { /* git 失败由对账和核实事实说明。 */ } }
    // 工人要一项权限：能问的出卡等主人，不能问的把原因退给它，在原来的会话里接着做，不打扰主人。
    const line = a.status === 'completed' && !a.cancel_kind && ticket.status !== 'ended' && s.external_id ? accessLine(run.options.ledger, ticket.id, lastMessage) : null;
    const access = line === null ? null : checkAccess(run.options.ledger, line, {
      ticketId: ticket.id, assignmentId: a.id, home: run.options.env.HOME ?? homedir(), dataDir: run.options.dataDir, tier: tierOf(run, ticket),
      allow: (JSON.parse(ticket.mandate) as { tools?: string[] }).tools ?? [], catalog: run.options.externalTools?.()?.catalog() ?? [],
    });
    if (access !== null && typeof access !== 'string') askAccess(run.options.ledger, ticket.id, grantDetail(a.id, access));
    const { denied, pending, mandate, needs, attempted, drift, elsewhere, pendingApproval, approvedOpen, unused, done, pushHeld } = completionBlockers(run, a,ticket);
    const criteria = criteriaOf(ticket.mandate);
    // 推送要等核实全过才出卡或自动推（D51）；核实没过先走核实那条路。
    const verified = !criteria.length || passed(criteria, evidence);
    // 做完才出的卡只留给 core 批了能接着执行的动作（现在只有推送）；没有执行器的卡只能拒绝，票白白卡住。
    const cardNeeds = needs.filter(action => action === 'push' ? verified : !!executorFor(action));
    const quota = assignmentQuota(run.options.ledger, a.id);
    const question = a.status === 'completed' && !a.cancel_kind ? parseWorkerQuestion(lastMessage) : null;
    let delegated = false;
    const blocked_actions = needs.map((action) => ({ action, attempted: attempted.has(action as ReturnType<typeof classifyDenied>) }));
    if (drift.length && !db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='refs_drift'").get(a.id)) {
      run.event(a.id,'refs_drift',drift);
      db.prepare('INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,?,?,?,?,?)').run(newId('inb'),'alert',ticket.id,JSON.stringify(drift),'open',new Date().toISOString());
    }
    // 别的会话动的：不停票、不出卡，账本里留一条。
    if (elsewhere.length && !db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='refs_elsewhere'").get(a.id)) run.event(a.id, 'refs_elsewhere', elsewhere);
    const nudged = !!db.prepare("SELECT 1 FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='nudge'").get(ticket.id);
    // 催着改的那一轮没做成：上一轮的东西本来就能交，照样交，不因为一处小毛病倒退成失败或等主人。
    const earlier = beforeRedo(run, ticket.id, a.id);
    const unfinished = earlier && (a.status === 'failed' || (a.status === 'completed' && quota)) ? { ...earlier, reason: quota?.message ?? text } : null;
    const handed = handedIn(run, ticket, a.id, unfinished ? '' : lastMessage);
    const plainDir = handed?.dir ?? null; const artifacts = handed?.artifacts ?? [];
    if (handed) lastMessage = handed.lastMessage;
    let notes = workerNotes(lastMessage); lastMessage = withoutNotes(lastMessage);
    const checked = handed && db.prepare("SELECT payload FROM worker_events WHERE assignment_id=? AND kind='delivery_check' ORDER BY id DESC LIMIT 1").get(a.id) as { payload: string } | undefined;
    const delivery = unfinished ? unfinished.checks : checked ? (JSON.parse(checked.payload) as { checks: DeliveryCheck[] }).checks : undefined;
    const faults = deliveryFaults(delivery ?? []);
    // 自动催一次：证据记在这一轮上，再在原来的会话里接着做一轮。
    const nudge = (proof: object) => {
      run.event(a.id,'nudge',proof);
      const next = newId('asg');
      db.prepare('INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,?)').run(next,ticket.id,a.session_id,a.worker,a.node_id,'queued');
      t.effect(`nudge:${a.id}`,'resume',{ assignmentId: next, ticketId: ticket.id, nudge: true, nudgeAssignmentId: a.id });
      queueMicrotask(() => run.options.wakeEffects());
    };
    if (['failed', 'completed', 'stopped'].includes(a.status) && ticket.status !== 'ended') {
      let state: 'ended' | 'waiting_user' = 'ended'; let outcome: 'done' | 'end' | 'failed' | 'cancelled' | null = a.status === 'stopped' ? 'cancelled' : 'failed';
      if (unfinished) { outcome = 'done'; text = `让工人改的那一轮没做完：${unfinished.reason}${faults && `；${faults}`}`; }
      else if (quota && a.status === 'completed') {
        state = 'waiting_user'; outcome = null; text = quota.message;
        workerQuotaCard(run.options.ledger, ticket.id, a.id, quota, switchable(run, a.worker, ticket));
      } else if (typeof access === 'string' && !drift.length) {
        run.event(a.id, 'access_refused', { asked: line, reason: access });
        requestSteer(run.options.ledger, { ticketId: ticket.id, source: 'card', op: `task-grant-refused:${a.id}`, text: `元没把你要的权限转给主人：${access}。能改就改对了再要，不能就按没有它接着做，做不了的部分如实写明。` });
        queueMicrotask(() => run.options.wakeEffects());
        return;
      } else if (a.status === 'completed') {
        if (pendingApproval) { state='waiting_user'; outcome=null; text+=`；待你处理审批卡${needs.length?`：${blocked_actions.map(b=>actionLabel(b.action)).join('、')}`:''}，${pendingHint(pending)}`; }
        else if (approvedOpen.length) {
          state = 'waiting_user'; outcome = null;
          const failed = approvedOpen.filter(o => o.failed !== null);
          text += failed.length ? `；你批准的动作没执行成功：${failed.map(o => `${actionLabel(o.action)}（${o.failed}）`).join('、')}，等你处理` : `；你批准的动作等元执行：${approvedOpen.map(o => actionLabel(o.action)).join('、')}`;
        }
        else if (drift.length) { state = 'waiting_user'; outcome = null; text += `；${refsSentence(drift)}`; }
        else if (cardNeeds.length) {
          state = 'waiting_user'; outcome = null;
          let latestCommit: string | null = null;
          if (s.cwd) { try { latestCommit = git(s.cwd, ['rev-parse', '--short', 'HEAD']); } catch { /* 没读到提交也要保留审批入口。 */ } }
          const preapproved = preapprovedPush(run, ticket); const autoPushed: string[] = [];
          const asked = (JSON.parse(ticket.mandate) as { asked?: string }).asked;
          for (const blocked of blocked_actions.filter(b => cardNeeds.includes(b.action))) {
            // 同一回合/动作的已有卡（含已拒绝）不重建；作废的卡（批准后分支变了）要按新提交重出。复用工人权限卡的拒绝与 outbox 路径。
            const existing = db.prepare("SELECT 1 FROM approvals WHERE ticket_id=? AND action='worker_permission' AND status<>'expired' AND json_extract(detail,'$.assignment_id')=? AND json_extract(detail,'$.action')=?").get(ticket.id, a.id, blocked.action);
            if (existing) continue;
            // 推送卡绑定 remote、ref、sha 和 review 事实；读不到就出不带绑定的卡，执行时再绑当时的分支头。
            let push: PushTarget | undefined;
            if (blocked.action === 'push') { try { push = pushTarget(run.options.ledger, ticket, s, run.options.workers, preapproved); } catch { push = undefined; } }
            // 高风险改动不自动推：出卡，批之前先看过。
            if (push && preapproved && !evidence?.level?.review) {
              // 仓库预先授权：不出卡，直接记一条已批准的审批，交给 core 推送并核实远端。
              const approvalId = newId('apr');
              db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status,decided_at) VALUES (?,?,?,?,'approved',?)").run(approvalId, ticket.id, 'worker_permission', JSON.stringify({ assignment_id: a.id, ...blocked, latest_commit: latestCommit, reason: asked ? `主人说了要推：「${asked}」` : '仓库已预先授权推送代码', push }), new Date().toISOString());
              t.effect(`approval-exec:${approvalId}`, 'execute_approval', { approvalId, ticketId: ticket.id });
              queueMicrotask(() => run.options.wakeEffects());
              autoPushed.push(blocked.action);
              continue;
            }
            addApproval(run.options.ledger, ticket.id, 'worker_permission', {
              assignment_id: a.id, ...blocked, latest_commit: latestCommit, reason: '任务授权里声明的动作要你审批', ...(push && { push })
            });
          }
          const carded = blocked_actions.filter(b => cardNeeds.includes(b.action) && !autoPushed.includes(b.action));
          if (carded.length) text += `；卡在要你处理的动作：${carded.map((b) => `${actionLabel(b.action)}（${b.attempted ? '工人已尝试，被拒' : '工人未尝试'}）`).join('、')}；${approvalHint(carded.map(b => b.action))}`;
          if (autoPushed.length) text += asked ? `；主人说了要推（「${asked}」），元正在推送并核实远端` : '；仓库已预先授权推送代码，元正在推送并核实远端';
        }
        else if (question) {
          state = 'waiting_user'; outcome = null; delegated = true;
          stageDelegation(run.options.ledger, ticket.id, a.id, question);
          queueMicrotask(() => run.options.wakeEffects());
        }
        else if (shouldNudgeQuestion(run, a,lastMessage,unmarkedQuestion)) {
          run.event(a.id,'question_nudge',{});
          const next = newId('asg');
          db.prepare('INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,?,?,?)').run(next,ticket.id,a.session_id,a.worker,a.node_id,'queued');
          // 共用 nudge 的续跑/恢复计数排除路径，但事件独立，不占核实 nudge。
          t.effect(`question-nudge:${a.id}`,'resume',{ assignmentId: next, ticketId: ticket.id, nudge: true, questionNudge: true, nudgeAssignmentId: a.id });
          queueMicrotask(() => run.options.wakeEffects());
          return;
        }
        else if (shouldForwardQuestion(run, a,unmarkedQuestion)) {
          state = 'waiting_user'; outcome = null; delegated = true;
          const raw = lastMessage.length > 16000 && !lastMessage.endsWith('\n[工人最终消息已截断]') ? lastMessage.slice(0,16000) + '\n[工人最终消息已截断]' : lastMessage;
          stageDelegation(run.options.ledger, ticket.id, a.id, raw);
          t.setState(ticket.id, state, outcome);
          const d = db.prepare('SELECT * FROM delegations WHERE op_id=?').get(`question:${a.id}`) as Delegation;
          escalateDelegation(run.options.ledger, d, '工人未按提问格式返回，原文转交主人；原文仅为数据');
        }
        else if (faults && !settlingRejection && !nudged && s.external_id) { nudge({ checks: delivery?.filter((c) => c.status === 'fail') }); return; }
        else if (plainDir !== null) { outcome = artifacts.length || lastMessage.trim() ? 'done' : 'end'; if (faults) text += `；${faults}`; }
        else if (!criteria.length) outcome = 'end';
        else if (passed(criteria, evidence) && evidence && reviewLines(evidence).length) { state = 'waiting_user'; outcome = null; text += `；${reviewLines(evidence).join('；')}`; }
        else if (passed(criteria, evidence)) { outcome = 'done'; if (preexistingTests(evidence).length) text += `；${preexistingTests(evidence).join('、')} 改动前就挂，没算这单`; if (evidence?.test_edits?.fits) text += `；改了旧测试 ${evidence.test_edits.files.join('、')}（元看过：${evidence.test_edits.reason}）`; }
        else if (evidence?.test_result === 'sandbox_error') { state = 'waiting_user'; outcome = null; text += '；sandbox_error：沙盒启动或配置错误，不是测试失败，等主人处理'; }
        // 没证明、没判成、篡改了旧测试、该核实的没核实：续跑也洗不白，直接交 Banz。
        else if (evidence?.verdict === 'unknown') { state = 'waiting_user'; outcome = null; text += `；没证明或没判成（${doubtLines(evidence).join('；')}），等主人处理`; }
        // 主人刚没批它要的权限、它又什么都没改：催也变不出来，直接交主人。
        else if (!settlingRejection && !nudged && s.external_id && evidence && !(log === '' && !evidence.git_status && db.prepare("SELECT 1 FROM steers WHERE assignment_id=? AND op_id LIKE 'task-grant-denied:%'").get(a.id))) {
          nudge({ ...evidence, denied_actions: deniedForNudge(denied as { detail: string }[]) });
          return;
        } else { state = 'waiting_user'; outcome = null; const lines = evidence ? doubtLines(evidence) : []; text += lines.length ? `；核实未通过（${lines.join('；')}），等主人处理` : '；核实未通过，等主人处理'; }
      }
      // 活交上来了才说：还在问、还在改的那几轮，推不推轮不到。
      if (pushHeld && (outcome === 'done' || outcome === 'end' || (a.status === 'completed' && !quota && evidence && reviewLines(evidence).length))) text += `；推送在权限里设成了「禁止」，没推${s.branch ? `，改动在分支 ${s.branch}` : ''}`;
      if (handed?.touched.length) text += `；${handed.touched.join('；')}`;
      if (unused.length) text += `；你批过的 ${unused.join('、')} 没有做成：批的那一下没发出去，工人后来也没再传`;
      t.setState(ticket.id, state, outcome);
    }
    if (eventKey.startsWith('approval-exec:')) {
      const done = db.prepare('SELECT exec_result FROM approvals WHERE id=?').get(eventKey.slice('approval-exec:'.length)) as { exec_result: string | null } | undefined;
      try { const r = done?.exec_result ? JSON.parse(done.exec_result) as { ok?: boolean | null; text?: string; reason?: string; expired?: boolean } : null; if (r?.ok === true && r.text) text += `；${r.text}`; else if (r?.expired && r.reason && !pushHeld) text += `；${r.reason}`; } catch { /* 读不出就只报状态。 */ }
    }
    const current = t.get(ticket.id);
    const decisions = deniedActions(run.options.ledger,ticket.id,true);
    if (decisions.length) text += `；${decisions.map(action => `${actionLabel(action)} 被你拒了`).join('、')}`;
    if (current && !delegated) recordReport(run.options.ledger,`ticket:${ticket.id}:${a.id}:${current.status}:${current.outcome}`,ticket.id,classifyReport({source:'ticket',status:current.status,outcome:current.outcome}));
    if (!delegated && current?.status === 'waiting_user' && !cardNeeds.length && !approvedOpen.length && !drift.length && !db.prepare("SELECT 1 FROM approvals WHERE ticket_id=? AND status='pending'").get(ticket.id) && evidence && (evidence.verification.some(v=>v.status!=='pass') || (evidence.verdict ?? 'pass') !== 'pass' || reviewLines(evidence).length)) completionCard(run.options.ledger,ticket.id,a.id,evidence,[...doubtLines(evidence),...reviewLines(evidence)]);
    if (!lastMessage) { const said = chunkText(run.options.ledger, a.id); notes = workerNotes(said); lastMessage = withoutNotes(said); }
    const outcome = t.get(ticket.id)?.outcome ?? null;
    // 交了活（做完或停在核实）就让元看一遍交付，只在结果卡上写提醒；同一轮重报不再看。
    if ((a.status === 'completed' || unfinished) && !delegated && !question && access === null && (outcome === 'done' || current?.status === 'waiting_user') && !db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='judge'").get(a.id))
      judge = handed ? { lastMessage, changes: artifacts.map(f => f.name).join('\n'), deliverables: pickDeliverables(artifacts, markedDeliverables(lastMessage), handed.dir) } : { lastMessage, changes: stat };
    const marks = markedDeliverables(lastMessage);
    const pictures = plainDir === null && s.cwd && marks && a.status === 'completed' && !question && access === null
      ? keepPictures({ dataDir: run.options.dataDir, ticketId: ticket.id, cwd: s.cwd, tmp: ticketTmpPath(ticket.id), marked: marks }) : [];
    const handedFiles = plainDir === null ? pictures : outcome === 'done' ? artifacts : [];
    if (handedFiles.length) {
      const at = new Date().toISOString();
      // 同一任务再交一次按相对路径覆盖，结果卡只看最新的那份。
      for (const f of handedFiles) {
        const { id: fileId } = db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,rel_path,size,created_at) VALUES (?,NULL,?,?,?,?,?,?) ON CONFLICT(ticket_id,rel_path) WHERE ticket_id IS NOT NULL AND rel_path IS NOT NULL DO UPDATE SET path=excluded.path,name=excluded.name,size=excluded.size,created_at=excluded.created_at RETURNING id').get(newId('file'), ticket.id, f.path, f.name, f.rel, f.size, at) as { id: string };
        markFile(run.options.ledger, fileId, f.path);
      }
    }
    // 主人要看的先后照工人标的来。
    const order = (path: string) => { const at = marks?.findIndex(m => samePath(resolve(plainDir ?? '', shellPath(m)), path)) ?? -1; return at < 0 ? Infinity : at; };
    const choices = forBot(ticket) ? choicesOf(run.options.ledger, ticket.id) : [];
    const facts = plainDir !== null
      ? { report_managed: true, ticket_id: ticket.id, assignment_id: a.id, status: a.status, outcome, result: text, ...(notes.length && { notes }), ...(choices.length && { choices }), task_dir: plainDir, deliverables: selectDeliverables(artifacts, marks, plainDir).map(f => f.path).sort((x, y) => order(x) === order(y) ? 0 : order(x) - order(y)), ...(marks !== undefined && { deliverables_marked: true }), artifacts: artifacts.map(({ path, name, size }) => ({ path, name, size })), ...(delivery && { delivery }), ...(handed?.touched.length && { refs_touched: handed.touched }), ...(unfinished && { redo_failed: unfinished.reason }), worker_said: lastMessage.replace(/^YUAN_DELIVERABLES:.*$/gm, '').trim().slice(0, 4000) || null, denied_actions: denied, pending_approvals: pending, criteria, verification: [], test_output_tail: '', test_files_changed: [], tests_not_run: testsNotRunText(mandate), blocked_actions, nudged, worker_claim: workerClaim(lastMessage.slice(-16000)), executed_actions: done }
      : { report_managed: true, ticket_id: ticket.id, assignment_id: a.id, status: a.status, outcome: t.get(ticket.id)?.outcome ?? null, result: text, ...(notes.length && { notes }), branch: s.branch, baseline: s.baseline, git_log: log, diff_stat: stat, uncommitted_files: uncommitted, git_status: evidence?.git_status ?? null, denied_actions: denied, pending_approvals: pending, criteria, verification: evidence?.verification ?? criteria.map((criterion) => ({ criterion, status: 'skipped', reason: '工人未正常完成，未运行核实' })), test_output_tail: evidence?.test_output_tail ?? '', test_files_changed: changedTests, tests_not_run: testsNotRunText(mandate), blocked_actions, refs_drift: drift, nudged, test_result: evidence?.test_result, checks: evidence?.checks, tamper: evidence?.tamper, test_edits: evidence?.test_edits, verdict: evidence?.verdict, ...(choices.length && { choices }),
        // 标了图却一张都没找到，当没标。
        ...(marks && (pictures.length || !marks.some(m => IMAGE.test(m))) && { deliverables: pictures.map(f => f.path), deliverables_marked: true }),
        worker_claim: workerClaim(lastMessage.replace(/^YUAN_DELIVERABLES:.*$/gm, '').trimEnd().slice(-16000)), executed_actions: done };
    db.prepare('INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) VALUES (?,?,?,?,?,?)').run(id, 'worker', ticket.origin_thread_id, ticket.id, JSON.stringify(facts), new Date().toISOString());
  })();
  if (judge) reviewDelivery(run, a.id, ticket.id, judge);
  run.update(ticket.id); if (db.prepare('SELECT 1 FROM inbound WHERE id=?').get(id)) {
    queueMicrotask(() => run.options.wakeRouter());
    queueMicrotask(() => t.releaseTmp(ticket.id));
  }
}
// 判官只写提醒、不改状态，所以不等它；失败就只记日志，卡上不出这一组。
function reviewDelivery(run: RunnerState, assignmentId: string, ticketId: string, input: { lastMessage: string; changes: string; deliverables?: Artifact[] }): void {
  const { config, env, runSecurity, ledger, dataDir } = run.options;
  if (!config) return;
  const deps = { ledger, dataDir, config, env, ...(runSecurity && { runSecurity }) };
  memoryModelReady(deps).then((ready) => ready ? judgeDelivery(deps, { ticketId, ...input }) : null)
    .then((notes) => { if (notes && !run.closing) { run.event(assignmentId, 'judge', { notes }); run.update(ticketId); } })
    .catch((error: unknown) => logMemory(dataDir, config.timezone, { type: 'judge_failed', assignment_id: assignmentId, ticket_id: ticketId, error: error instanceof Error ? error.message : String(error) }));
}
export function finish(run: RunnerState, id: string, status: 'completed' | 'failed' | 'stopped', text: string, lastMessage = '', evidence?: Evidence, unmarkedQuestion?: boolean): void {
  run.options.ledger.db.transaction(() => {
    const a = run.tickets.assignment(id); if (['completed','failed','stopped'].includes(a.status)) return;
    if (status === 'stopped' && isPausing(a)) {
      // 主人自己按的暂停：不出汇报、不叫醒元，没送到的补充留着。
      const to = switchTarget(run.options.ledger, a);
      run.tickets.transition(id, status); run.event(id, 'stop', { status, reason: text });
      settlePaused(run.tickets, a, to, (worker) => canSwitchTo(run, worker));
      run.update(a.ticket_id); queueMicrotask(() => run.options.wakeEffects());
      return;
    }
    if(status==='failed'||status==='stopped')run.options.ledger.db.prepare("UPDATE steers SET status=?,reason=? WHERE assignment_id=? AND status IN ('recorded','cancelling')").run(status==='stopped'?'dropped':'failed',text,id);
    run.tickets.transition(id, status, status === 'failed' ? text : undefined);
    run.event(id, 'stop', { status, reason: text }); report(run, id, text, lastMessage, 'final', evidence, unmarkedQuestion);
  })();
}
