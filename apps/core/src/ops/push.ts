import { basename } from 'node:path';
import { platform } from '../platform/index.ts';
import type { CorePushEvidence, PushReviewSection, PushTarget, Ticket, WorkerSession } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import type { Ledger } from '../ledger/db.ts';
import { ApprovalExpired, type ApprovalExecutor } from '../ledger/approval-executors.ts';
import { redact } from '../memory/redact.ts';
import { repoPush, type WorkersRegistry } from '../workers/registry.ts';
import { git } from '../workers/worktree.ts';
import { describeHits, runCommand, scanCommits, type RunCommand } from './secret-scan.ts';

// 推送只由 core 执行（D51、D52、ADR-034、ADR-040）。工人只本地提交；这里按固定顺序做：
// 核对 sha 与批准时一致 → ls-remote 查幂等 → gitleaks 扫 base..sha → push（不跑钩子、不强推）→ 再 ls-remote 核实。
// 任何一步读不到、超时、对不上，一律按失败处理，不推或不算完成。

const SHA = /^[0-9a-f]{40}$/;
const REMOTE = /^[A-Za-z0-9._-]+$/;
const SENSITIVE = /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i;

// 远端地址可能带凭据（https://user:token@…），先脱敏；读不到记 null。
function readRemoteUrl(cwd: string, remote: string): string | null {
  try { return redact(git(cwd, ['remote', 'get-url', '--', remote])).text || null; } catch { return null; }
}
export function isSensitivePath(path: string): boolean { return SENSITIVE.test(basename(path)); }

function mandateRemote(ticket: Ticket, workers: WorkersRegistry): string {
  const mandate = JSON.parse(ticket.mandate) as { repo: string; push_remote?: string };
  return mandate.push_remote ?? repoPush(workers, mandate.repo).remote;
}

// 看板 diff 卡要的事实；顺序固定：新增敏感文件 → 删除的文件 → 元替你拍的板 → diffstat。
export function pushTarget(ledger: Ledger, ticket: Ticket, session: WorkerSession, workers: WorkersRegistry, preapproved = false): PushTarget {
  if (!session.cwd || !session.branch) throw new Error('任务目录或分支没读到');
  const remote = mandateRemote(ticket, workers);
  const ref = `refs/heads/${session.branch}`;
  const sha = git(session.cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  if (!SHA.test(sha)) throw new Error('分支提交没读到');
  const base = session.baseline;
  const remoteUrl = readRemoteUrl(session.cwd, remote);
  const names = (filter: string) => base ? git(session.cwd ?? '', ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', `--diff-filter=${filter}`, base, sha, '--'], 200000).split('\n').filter(Boolean) : [];
  const added = names('A'); const deleted = names('D');
  const delegations = (ledger.db.prepare('SELECT question,answer,status FROM delegations WHERE ticket_id=? ORDER BY created_at,rowid').all(ticket.id) as { question: string; answer: string | null; status: string }[])
    .map(d => ({ question: redact(choices(d.question).text).text.slice(0, 500), answer: d.answer === null ? null : redact(d.answer).text.slice(0, 500), status: d.status }));
  const diffstat = base ? git(session.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--stat', base, sha, '--'], 8000) : '没有基线，diffstat 读不出';
  const review: PushReviewSection[] = [
    { kind: 'sensitive_added', items: added.filter(isSensitivePath).map(p => redact(p).text) },
    { kind: 'deleted', items: deleted.map(p => redact(p).text) },
    { kind: 'delegations', items: delegations },
    { kind: 'diffstat', text: redact(diffstat).text },
  ];
  return { remote, remote_url: remoteUrl, ref, sha, base, review, ...(preapproved && { preapproved: true }) };
}

export type PushExecutorOptions = {
  workers: () => WorkersRegistry;
  /** 测试注入：替换 git/gitleaks 的执行；默认真的跑命令。 */
  run?: RunCommand;
  gitleaks?: { binary?: string; timeoutMs?: number; run?: RunCommand };
  pushTimeoutMs?: number;
};

const tail = (text: string) => redact(text.trim().split('\n').slice(-8).join('\n')).text.slice(-1200);

export function createPushExecutor(options: PushExecutorOptions): ApprovalExecutor {
  const run = options.run ?? runCommand;
  return async ({ approval, detail, ticket, session, verified, record }) => {
    if (!session?.cwd || !session.branch) throw new Error('任务目录或分支没读到，没推');
    const cwd = session.cwd;
    const bound = detail.push as PushTarget | undefined;
    const ref = bound?.ref ?? `refs/heads/${session.branch}`;
    const remote = bound?.remote ?? mandateRemote(ticket, options.workers());
    if (!REMOTE.test(remote) || remote.startsWith('-')) throw new Error('远端名不合法，没推');
    if (!/^refs\/heads\/[^\s:+~^?*[\\]+$/.test(ref) || ref.includes('..')) throw new Error('目标分支名不合法，没推');
    let head: string;
    try { head = git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${session.branch}^{commit}`]); } catch { throw new Error('分支提交没读到，没推'); }
    if (!SHA.test(head)) throw new Error('分支提交没读到，没推');
    // 第一步：批准时绑定的提交必须还是分支头；又多了提交，这张卡作废、重新出卡。
    if (bound && bound.sha !== head) throw new ApprovalExpired('批准之后分支又有新提交，这张卡作废，元重新出卡');
    const sha = bound?.sha ?? head;
    if (!verified) throw new Error('核实没通过，没推');
    const base = bound ? bound.base : session.baseline;
    const remoteUrl = bound ? bound.remote_url : readRemoteUrl(cwd, remote);
    // 推送和查远端用 Banz 的 HOME（凭据、ssh agent），但不让 git 弹交互、不跑任何钩子。
    const env: NodeJS.ProcessEnv = Object.fromEntries([...['PATH', 'HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR', ...platform.shell.envKeys].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]), ['LANG', 'C.UTF-8'], ['GIT_TERMINAL_PROMPT', '0']]) as NodeJS.ProcessEnv;
    const timeoutMs = options.pushTimeoutMs ?? 60000;
    const evidence: CorePushEvidence = { approval_id: approval.id, session_id: session.id, remote, remote_url: remoteUrl, ref, sha, base, ls_remote_before: null, ls_remote_after: null, gitleaks: { version: null, exit_code: null }, pushed: false, verified: false, stderr_tail: '', ...(!bound && { bound_at_execution: true as const }) };
    const lsRemote = async (): Promise<string | null> => {
      const r = await run('git', ['-c', 'core.hooksPath=/dev/null', 'ls-remote', '--exit-code', remote, ref], { cwd, env, timeoutMs });
      if (r.timedOut) throw new Error('查远端超时');
      if (r.status === 2) return '';
      if (r.status !== 0) { evidence.stderr_tail = tail(r.stderr || r.error || ''); throw new Error('远端读不到'); }
      const line = r.stdout.split('\n').map(l => l.split('\t')).find(([, name]) => name === ref);
      return line?.[0] ?? '';
    };
    const fail = (message: string): never => { record(evidence); throw new Error(message); };
    try { evidence.ls_remote_before = await lsRemote(); }
    catch (error) { fail(`推之前${error instanceof Error ? error.message : '远端读不到'}，没推`); }
    // 第二步：远端已经是这个提交（重放、上次推完没来得及记），不再推第二次。
    if (evidence.ls_remote_before === sha) {
      evidence.ls_remote_after = sha; evidence.verified = true; record(evidence);
      return `远端 ${remote} 的 ${ref.slice('refs/heads/'.length)} 已经是提交 ${sha.slice(0, 7)}，没有重复推送`;
    }
    // 第三步：扫密钥。命中只报文件、行号和规则名，原文不进卡、不进日志。
    const scan = await scanCommits({ worktree: cwd, base, sha, ...options.gitleaks });
    evidence.gitleaks = { version: scan.version, exit_code: scan.exitCode };
    if (!scan.ok) fail(scan.hits.length ? `扫到疑似密钥，没推：${describeHits(scan.hits)}` : `${scan.reason}，没推`);
    // 第四步：推。refspec 只用 <sha>:<ref>，不带 +、不带 --force；远端拒绝非快进就失败，不重试、不 rebase。
    const pushed = await run('git', ['-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', '--porcelain', remote, `${sha}:${ref}`], { cwd, env, timeoutMs });
    evidence.stderr_tail = tail(pushed.stderr || pushed.error || '');
    if (pushed.timedOut) fail('推送超时，远端状态未知，没有重试');
    if (pushed.status !== 0) fail(`远端拒绝了推送：${evidence.stderr_tail || '没有说明'}`);
    evidence.pushed = true;
    // 第五步：再查一次远端，对上了才算推成。
    try { evidence.ls_remote_after = await lsRemote(); }
    catch (error) { fail(`推完${error instanceof Error ? error.message : '远端读不到'}，不算推成`); }
    if (evidence.ls_remote_after !== sha) fail('推完核实远端没对上，不算推成');
    evidence.verified = true; record(evidence);
    return `推到 ${remote} 的 ${ref.slice('refs/heads/'.length)}，提交 ${sha.slice(0, 7)}，远端已核实`;
  };
}
