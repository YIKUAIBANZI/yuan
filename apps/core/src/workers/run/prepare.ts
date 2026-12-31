import type { Ticket } from '@yuan/shared';
import { policyFloorAllowList } from '../../policy/pdp.ts';
import { getPermissionPolicy } from '../../settings/store.ts';
import { liveGrants } from '../../ledger/task-grants.ts';
import { Tickets, type ContinueFrom } from '../../ledger/tickets.ts';
import type { WorkerTier } from '../permission-policy.ts';
import { ensureWorktree, git, validateRepo } from '../worktree.ts';
import { join } from 'node:path';
import { prepareTicketTmp, workerEnvironment, resolveSandbox, buildPlainSandboxConfig, type buildSandboxConfig } from '../sandbox.ts';
import { plainTaskDir, plainHands } from '../task-dir.ts';
import type { Hands } from '../../agent/types.ts';
import { looseTier, workerTier, type WorkersRegistry } from '../registry.ts';
import { snapshotRefs } from '../refs-snapshot.ts';
import { openGitTrace } from '../git-trace.ts';
import { touchedBefore } from './refs-touched.ts';
import { openEnv } from './open-env.ts';
import { deniedByPolicy } from './permissions.ts';
import { recordBaseline } from './round.ts';
import type { RunnerState } from './state.ts';
// 坏基线原样带过去，由 reconcileRefs 判 fail closed。
const carriedSnapshot = (payload: string): unknown => { try { return JSON.parse(payload); } catch { return payload; } };
export type Workspace = ReturnType<typeof prepareWorkspace>;
/** 起工人之前的现场：worktree 或任务目录、档位、环境、沙盒、地板垫片放行。 */
export function prepareWorkspace(run: RunnerState, turn: { id: string; ticket: Ticket; session: ReturnType<Tickets['session']>; worker: WorkersRegistry['workers'][string]; home: string; native: { read: string[] } | undefined; nudgeEffect: { payload: string } | undefined }) {
  const { id, ticket, session: s, worker, home, native, nudgeEffect } = turn;
  const taskDir = plainTaskDir(ticket.mandate);
  let target: { repo: string; worktree: { cwd: string; branch: string; baseline: string } } | null = null;
  let plain: { hands: Hands; taskDir: string; tmp: string } | null = null;
  let tier: WorkerTier; let cwd: string; let tmp: string; let env: Record<string, string>; let sandbox: ReturnType<typeof buildSandboxConfig> | undefined;
  if (taskDir === null) {
    const mandate = JSON.parse(ticket.mandate) as { repo: string; continue_from?: ContinueFrom };
    const repo = validateRepo(mandate.repo);
    tier = workerTier(run.options.workers, repo);
    if (!s.baseline) {
      // 接着上一单做：从它分支的顶端起，核实量的只是这一单自己的那段。接手没开出分支就失败的单，照旧从 HEAD 起。
      s.baseline = git(repo, ['rev-parse', mandate.continue_from?.branch ? `refs/heads/${mandate.continue_from.branch}^{commit}` : 'HEAD']);
      run.options.ledger.db.prepare('UPDATE sessions SET baseline=? WHERE id=?').run(s.baseline, s.id);
    }
    const worktree = ensureWorktree(run.options.dataDir, ticket.id, ticket.title, repo, s);
    run.options.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=? WHERE id=?').run(worktree.cwd, worktree.branch, worktree.baseline, s.id);
    tmp = prepareTicketTmp(ticket.id);
    // 假设：未注入启动身份的独立 runner 也使用本地工人身份。
    env = workerEnvironment(tmp,run.options.identity ?? { name: 'YUAN Worker', email: 'yuan-worker@localhost' }, tier === 'open' ? home : undefined);
    if (tier !== 'open') sandbox = resolveSandbox({ repo, worktree: worktree.cwd, tmp, branch: worktree.branch, home, dataDir: run.options.dataDir });
    // 崩溃恢复：上一轮没走到对账，沿用旧基线，否则漂移会被新快照吃掉。nudge 的上一轮已对账，重拍。
    const unreconciled = nudgeEffect ? undefined : run.options.ledger.db.prepare("SELECT w.payload FROM worker_events w JOIN assignments x ON x.id=w.assignment_id WHERE x.ticket_id=? AND w.kind='refs_snapshot' ORDER BY w.id DESC LIMIT 1").get(ticket.id) as { payload: string } | undefined;
    run.event(id,'refs_snapshot',unreconciled ? carriedSnapshot(unreconciled.payload) : snapshotRefs(repo));
    touchedBefore(run, ticket.id, id, repo);
    Object.assign(env, openGitTrace(tmp, id));
    target = { repo, worktree }; cwd = worktree.cwd;
  } else {
    // 没仓库：没有 worktree、分支和基线，工人直接在任务目录里干活。
    run.options.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=NULL,baseline=NULL WHERE id=?').run(taskDir, s.id);
    recordBaseline(run, id, ticket, taskDir);
    tier = looseTier(run.options.workers); cwd = taskDir;
    tmp = prepareTicketTmp(ticket.id);
    env = workerEnvironment(tmp,run.options.identity ?? { name: 'YUAN Worker', email: 'yuan-worker@localhost' }, tier === 'open' ? home : undefined);
    const hands = plainHands(run.options.dataDir, run.options.config);
    if (tier !== 'open') sandbox = buildPlainSandboxConfig({ hands, taskDir, tmp, openNetwork: worker.adapter === 'claude-agent-acp' });
    plain = { hands, taskDir, tmp };
  }
  if (native) sandbox?.filesystem.allowRead.push(...native.read);
  const floorLog = join(tmp, 'yuan-floor.log');
  const { tools: allow, floor_allowed: saidAllowed = [] } = JSON.parse(ticket.mandate) as { tools?: string[]; floor_allowed?: string[] };
  const livePolicy = run.options.policy?.() ?? getPermissionPolicy(run.options.ledger);
  // 主人派活时明说了的地板动作：垫片放行，权限请求也放行；权限里设成「禁止」的，说过也不放。
  const floorAllowed = saidAllowed.filter((a) => !deniedByPolicy(livePolicy, a));
  const shimAllow = [...new Set([...floorAllowed, ...policyFloorAllowList(livePolicy)])];
  // 主人给这一单放开的登录：垫片认这个变量，工人起来以后改不了，所以批了是重起一轮。
  const logins = liveGrants(run.options.ledger, ticket.id, id).flatMap(({ target: g }) => (g.can === 'login' ? [g.app] : []));
  if (tier === 'open') Object.assign(env, openEnv(run, worker), { YUAN_FLOOR_LOG: floorLog }, shimAllow.length && { YUAN_FLOOR_ALLOW: shimAllow.join(',') }, logins.length && { YUAN_FLOOR_LOGIN: logins.join(',') });
  return { target, plain, tier, cwd, tmp, env, sandbox, floorLog, allow, floorAllowed };
}
