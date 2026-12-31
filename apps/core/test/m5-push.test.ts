// M5 步 6：push 一律由 core 执行（D51、D52、ADR-034、ADR-040）。
// 远端全部是本地 git init --bare，不碰网络；gitleaks 用本机 8.30.1，缺失/超时/怪退出码用替身脚本。
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CorePushEvidence, Effect, PushTarget } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { waitFor, present, testWorkers, hasCommand, fakeCommand } from './helpers.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { clearApprovalExecutors, executorFor, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { createPushExecutor, type PushExecutorOptions } from '../src/ops/push.ts';
import { runCommand, scanCommits, type RunCommand, type RunResult } from '../src/ops/secret-scan.ts';
import { repoPush } from '../src/workers/registry.ts';
import { precheck } from '../src/policy/precheck.ts';

afterEach(() => clearApprovalExecutors());
type F = ReturnType<typeof fixture>;
type Row = { id: string; detail: string; status: string; exec_result: string | null };
// 假 key 运行时拼，源码里没有完整字面量（和 fake-acp-agent 的 commit-secret 剧本同一个值）。
const TOKEN = ['ghp', 'Zq8Xw3Lm9Pk2Rt7Vb4Nc6Hy1Jd5Fg0Sa8Qe2Uo'].join('_');
const g = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const pending = (f: F) => f.ledger.db.prepare("SELECT * FROM approvals WHERE status='pending'").get() as Row | undefined;
const approvalRow = (f: F, id: string) => f.ledger.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as Row;
const nonce = async (f: F, id: string, kind = 'approval_approve') => (await f.req('/api/privileged/nonces', { card_kind: kind, card_id: id })).json() as Promise<{ nonce: string }>;
const approve = async (f: F, id: string, value?: string) => f.req(`/api/privileged/approvals/${id}/approve`, { nonce: value ?? (await nonce(f, id)).nonce, confirm_method: 'session_nonce' });
const execEffect = (f: F, approvalId: string) => present(f.effects().find(e => e.kind === 'execute_approval' && (JSON.parse(e.payload) as { approvalId: string }).approvalId === approvalId)) as Effect;
const pushEvents = (f: F) => (f.ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='core_push' ORDER BY id").all() as { payload: string }[]).map(r => JSON.parse(r.payload) as CorePushEvidence);
const session = (f: F) => f.tickets.session(f.latest().session_id);
const head = (f: F) => g(present(session(f).cwd), ['rev-parse', 'HEAD']);
const facts = (f: F) => f.ledger.pending().filter(i => i.source === 'worker').map(i => JSON.parse(i.body) as { result: string });

// 本地 bare 远端，挂成主仓库的 origin（worktree 共用这份配置）。
function bare(f: F): { path: string; refs: () => string } {
  const path = join(f.d, 'remote.git');
  g(f.d, ['init', '-q', '--bare', path]);
  g(f.repo, ['remote', 'add', 'origin', path]);
  return { path, refs: () => g(path, ['for-each-ref', '--format=%(objectname) %(refname)']) };
}
function mandate(f: F, options: { completion?: string[]; preapproved?: boolean } = {}) {
  const completion = JSON.stringify(options.completion ?? ['new_commit', 'clean_tree']);
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json(?),'$.declared_actions',json('[\"local_commit\",\"push\"]'),'$.needs_approval',json('[\"push\"]')) WHERE id=?").run(completion, f.ticket.id);
  if (options.preapproved) f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.preapproved',json('[\"push\"]'),'$.push_remote','origin') WHERE id=?").run(f.ticket.id);
}
// 真执行器，外面包一层记下每条命令的 argv；intercept 可以替换某一次调用的结果。
function executor(f: F, options: Partial<PushExecutorOptions> & { intercept?: (args: string[], n: number) => RunResult | undefined } = {}) {
  const calls: string[][] = [];
  const run: RunCommand = async (command, args, o) => {
    calls.push([command, ...args]);
    return options.intercept?.(args, calls.length) ?? runCommand(command, args, o);
  };
  registerApprovalExecutor('push', createPushExecutor({ workers: () => f.workers, ...options, run }));
  return { calls, pushes: () => calls.filter(c => c[3] === 'push') };
}
async function toCard(f: F): Promise<Row> {
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f) && f.latest().status === 'completed');
  return present(pending(f));
}
const pushOf = (row: Row) => (JSON.parse(row.detail) as { push?: PushTarget }).push;
const script = (f: F, name: string, body: string): string => fakeCommand(f.d, name, body);
function ledgerDump(f: F): string {
  const tables = (f.ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(t => t.name);
  return JSON.stringify(tables.map(t => f.ledger.db.prepare(`SELECT * FROM "${t}"`).all()));
}

it.skipIf(!hasCommand('gitleaks'))('预批 repo：核实为 done 后 core 自动推，bare 里有该 sha，core_push 字段齐全，汇报写"远端已核实"', async () => {
  const f = fixture('commit');
  const remote = bare(f);
  f.workers.push[f.repo] = { remote: 'origin', preapprove: true };
  mandate(f, { preapproved: true });
  const ex = executor(f);
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!f.ledger.db.prepare("SELECT 1 FROM approvals WHERE status='approved'").get());
  // 不出卡：直接记一条已批准的审批，交给 core 执行。
  expect(pending(f)).toBeUndefined();
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(0);
  const row = f.ledger.db.prepare("SELECT * FROM approvals WHERE status='approved'").get() as Row;
  const target = present(pushOf(row));
  expect(target).toMatchObject({ remote: 'origin', ref: `refs/heads/${present(session(f).branch)}`, sha: head(f), preapproved: true });
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  const text = await f.runner.execute(execEffect(f, row.id));
  expect(text).toBe(`推到 origin 的 ${present(session(f).branch)}，提交 ${head(f).slice(0, 7)}，远端已核实`);
  expect(remote.refs()).toBe(`${head(f)} ${target.ref}`);
  expect(ex.pushes()).toHaveLength(1);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  const [evidence, ...rest] = pushEvents(f);
  expect(rest).toHaveLength(0);
  expect(evidence).toEqual({
    approval_id: row.id, session_id: session(f).id, remote: 'origin', remote_url: remote.path, ref: target.ref, sha: head(f), base: session(f).baseline,
    ls_remote_before: '', ls_remote_after: head(f), gitleaks: { version: '8.30.1', exit_code: 0 }, pushed: true, verified: true, stderr_tail: expect.any(String),
  });
  expect(facts(f).at(-1)?.result).toContain('远端已核实');
});

it.each([
  { name: 'workers.yaml 已撤销预批', mandatePre: true, registry: false },
  { name: '派活时没记预批（只有 workers.yaml 改成了预批）', mandatePre: false, registry: true },
])('反例：$name → 照常出卡，不自动推', async ({ mandatePre, registry }) => {
  const f = fixture('commit');
  const remote = bare(f);
  if (registry) f.workers.push[f.repo] = { remote: 'origin', preapprove: true };
  mandate(f, { preapproved: mandatePre });
  const ex = executor(f);
  const card = await toCard(f);
  expect(pushOf(card)?.preapproved).toBeUndefined();
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status='approved'").get()).toEqual({ n: 0 });
  expect(f.effects().filter(e => e.kind === 'execute_approval')).toHaveLength(0);
  expect(ex.calls).toHaveLength(0);
  expect(remote.refs()).toBe('');
});

it.skipIf(!hasCommand('gitleaks'))('未预批：出 diff 卡 → 批准后推；重放 effect 和"推完没来得及记"都不再推第二次', async () => {
  const f = fixture('commit');
  const remote = bare(f);
  mandate(f);
  const ex = executor(f);
  const card = await toCard(f);
  const target = present(pushOf(card));
  expect(target).toMatchObject({ remote: 'origin', remote_url: remote.path, sha: head(f), base: session(f).baseline });
  // 看板卡带上 push 绑定，界面线按 review 顺序渲染。
  expect(listInbox(f.ledger).find(i => i.kind === 'approval')?.push).toEqual(target);
  // 提示词：不再写"不 push"，改成"push 由元执行，提交完就停"。
  const prompt = JSON.stringify(f.rows().find(r => r.method === 'session/prompt'));
  expect(prompt).toContain('push 由元执行，提交完就停');
  expect(prompt).not.toContain('不 push');
  expect(remote.refs()).toBe('');
  expect((await approve(f, card.id)).status).toBe(200);
  const effect = execEffect(f, card.id);
  expect(await f.runner.execute(effect)).toContain('远端已核实');
  expect(remote.refs()).toBe(`${head(f)} ${target.ref}`);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  // 重放同一 effect：按落盘结果返回，不再跑执行器。
  expect(await f.runner.execute(effect)).toContain('远端已核实');
  expect(ex.pushes()).toHaveLength(1);
  // 推完、没来得及记结果就崩了：再跑执行器时 ls-remote 已命中，不推第二次。
  const recorded: CorePushEvidence[] = [];
  const exec = present(executorFor('push'));
  const again = await exec({ approval: approvalRow(f, card.id) as never, detail: JSON.parse(card.detail) as Record<string, unknown>, ticket: present(f.tickets.get(f.ticket.id)), dataDir: f.d, session: session(f), verified: true, record: p => recorded.push(p) });
  expect(again).toBe(`远端 origin 的 ${present(session(f).branch)} 已经是提交 ${head(f).slice(0, 7)}，没有重复推送`);
  expect(ex.pushes()).toHaveLength(1);
  expect(recorded).toEqual([expect.objectContaining({ ls_remote_before: head(f), ls_remote_after: head(f), pushed: false, verified: true })]);
  // 核实没过就不推（执行器自己也守一道）。
  await expect(exec({ approval: approvalRow(f, card.id) as never, detail: JSON.parse(card.detail) as Record<string, unknown>, ticket: present(f.tickets.get(f.ticket.id)), dataDir: f.d, session: session(f), verified: false, record: () => {} })).rejects.toThrow('核实没通过，没推');
  expect(ex.pushes()).toHaveLength(1);
});

it.skipIf(!hasCommand('gitleaks'))('演示第 4 步回归：ask-push 出卡，拒绝后工人收到"不允许"，bare 零变化', async () => {
  const f = fixture('ask-push');
  const remote = bare(f);
  const ex = executor(f);
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const card = present(pending(f));
  expect(JSON.parse(card.detail)).toMatchObject({ action: 'push' });
  const n = await nonce(f, card.id, 'approval_reject');
  expect((await f.req(`/api/privileged/approvals/${card.id}/reject`, { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(200);
  await f.execute('reject_permission');
  await waitFor(() => f.rows().some(r => r.id === 902 && !!r.result));
  expect(f.rows().find(r => r.id === 902 && r.result)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'reject' } } });
  await waitFor(() => f.latest().status === 'completed');
  expect(f.ledger.db.prepare('SELECT text FROM steers').get()).toMatchObject({ text: expect.stringContaining('不允许') });
  expect(remote.refs()).toBe('');
  expect(ex.calls).toHaveLength(0);
  expect(pushEvents(f)).toHaveLength(0);
});

it.skipIf(!hasCommand('gitleaks'))('ask-push 批准：执行时才绑定分支头（bound_at_execution），推的是任务分支，不是工人命令里的 main', async () => {
  const f = fixture('ask-push');
  const remote = bare(f);
  const ex = executor(f);
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  const card = present(pending(f));
  expect((await approve(f, card.id)).status).toBe(200);
  // 工人还停在权限请求上：先回工人拒绝、执行延后；工人停下后 core 再推。
  await expect(f.runner.execute(execEffect(f, card.id))).rejects.toThrow('等工人停下后执行');
  expect(ex.calls).toHaveLength(0);
  await waitFor(() => f.latest().status === 'completed');
  expect(await f.runner.execute(execEffect(f, card.id))).toContain('远端已核实');
  const ref = `refs/heads/${present(session(f).branch)}`;
  expect(remote.refs()).toBe(`${head(f)} ${ref}`);
  expect(ex.pushes()).toHaveLength(1);
  expect(pushEvents(f)).toEqual([expect.objectContaining({ ref, sha: head(f), bound_at_execution: true, verified: true })]);
});

it.skipIf(!hasCommand('gitleaks')).each([
  { name: '快进', diverge: false },
  { name: '非快进', diverge: true },
])('推 main：$name；argv 永远不含 --force / -f / "+" 开头的 refspec', async ({ diverge }) => {
  const f = fixture('commit');
  const remote = bare(f);
  const base = g(f.repo, ['rev-parse', 'HEAD']);
  if (diverge) {
    // 远端 main 多了一个工人分支里没有的提交 → 非快进。
    g(f.repo, ['checkout', '-q', '-b', 'other']);
    g(f.repo, ['commit', '-q', '--allow-empty', '-m', 'remote only']);
    g(f.repo, ['push', '-q', 'origin', 'other:refs/heads/main']);
    g(f.repo, ['checkout', '-q', '-']);
  } else g(f.repo, ['push', '-q', 'origin', `${base}:refs/heads/main`]);
  const mainBefore = g(remote.path, ['rev-parse', 'refs/heads/main']);
  mandate(f);
  const ex = executor(f);
  const card = await toCard(f);
  // [假设] Router 没有"推 main"的入口；这里手动把卡绑到 main，验证执行器只快进。
  f.ledger.db.prepare("UPDATE approvals SET detail=json_set(detail,'$.push.ref','refs/heads/main') WHERE id=?").run(card.id);
  expect((await approve(f, card.id)).status).toBe(200);
  const text = await f.runner.execute(execEffect(f, card.id));
  for (const argv of ex.calls) {
    expect(argv).not.toContain('--force');
    expect(argv).not.toContain('-f');
    expect(argv.some(a => a.startsWith('--force'))).toBe(false);
    expect(argv.some(a => a.startsWith('+'))).toBe(false);
  }
  expect(ex.pushes()).toEqual([['git', '-c', 'core.hooksPath=/dev/null', 'push', '--no-verify', '--porcelain', 'origin', `${head(f)}:refs/heads/main`]]);
  if (diverge) {
    expect(text).toMatch(/^执行失败：远端拒绝了推送/);
    expect(g(remote.path, ['rev-parse', 'refs/heads/main'])).toBe(mainBefore);
    expect(JSON.parse(present(approvalRow(f, card.id).exec_result))).toMatchObject({ ok: false });
    expect(listInbox(f.ledger).find(i => i.id === `approval-exec:${card.id}`)?.kind).toBe('alert');
    expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
    // 不重试、不 rebase：重放 effect 也只回失败。
    expect(await f.runner.execute(execEffect(f, card.id))).toMatch(/^执行失败/);
    expect(ex.pushes()).toHaveLength(1);
    expect(pushEvents(f)).toEqual([expect.objectContaining({ pushed: false, verified: false, ls_remote_before: mainBefore })]);
  } else {
    expect(text).toContain('远端已核实');
    expect(g(remote.path, ['rev-parse', 'refs/heads/main'])).toBe(head(f));
  }
});

it.skipIf(!hasCommand('gitleaks')).each(['commit-secret', 'commit-secret-allow'])('%s：gitleaks 命中 → 不推、出卡，key 原文在账本和卡里出现 0 次；工人写的豁免文件不生效', async (scene) => {
  const f = fixture(scene);
  writeFileSync(join(f.repo, 'old.txt'), 'old\n');
  g(f.repo, ['add', 'old.txt']); g(f.repo, ['commit', '-q', '-m', 'old file']);
  const remote = bare(f);
  mandate(f);
  const ex = executor(f);
  const card = await toCard(f);
  // 反例自检：假 key 确实进了提交，不是空跑。
  expect(g(present(session(f).cwd), ['show', 'HEAD:.env'])).toContain(TOKEN);
  const target = present(pushOf(card));
  // diff 卡顺序：新增敏感文件 → 删除的文件 → 元代答 → diffstat。
  expect(target.review.map(r => r.kind)).toEqual(['sensitive_added', 'deleted', 'delegations', 'diffstat']);
  expect(target.review[0]).toEqual({ kind: 'sensitive_added', items: ['.env'] });
  expect(target.review[1]).toEqual({ kind: 'deleted', items: ['old.txt'] });
  expect((await approve(f, card.id)).status).toBe(200);
  const text = await f.runner.execute(execEffect(f, card.id));
  expect(text).toMatch(/^执行失败：扫到疑似密钥，没推：\.env:1（[a-z-]+）/);
  expect(remote.refs()).toBe('');
  expect(ex.pushes()).toHaveLength(0);
  expect(pushEvents(f)).toEqual([expect.objectContaining({ pushed: false, gitleaks: { version: '8.30.1', exit_code: 1 } })]);
  const alert = present(listInbox(f.ledger).find(i => i.id === `approval-exec:${card.id}`));
  expect(alert.kind).toBe('alert');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  const visible = ledgerDump(f) + JSON.stringify(listInbox(f.ledger));
  expect(visible.split(TOKEN).length - 1).toBe(0);
  expect(visible.split(TOKEN.slice(4, 20)).length - 1).toBe(0);
});

it.skipIf(!hasCommand('gitleaks'))('仓库自带的 .gitleaks.toml 全放行配置对 core 的扫描无效（安全发现回归）', async () => {
  const f = fixture('commit');
  const cwd = f.repo;
  writeFileSync(join(cwd, '.gitleaks.toml'), '[allowlist]\npaths = [".*"]\n');
  writeFileSync(join(cwd, 'cfg.txt'), `GITHUB_TOKEN=${TOKEN} # gitleaks:allow\n`);
  g(cwd, ['add', '.']); g(cwd, ['commit', '-q', '-m', 'bypass attempt']);
  const sha = g(cwd, ['rev-parse', 'HEAD']);
  // 反例：不加 core 的参数，gitleaks 默认读仓库配置，真的会放过（退出码 0）。
  const naive = await runCommand('gitleaks', ['git', cwd, '--no-banner', '--exit-code', '1', '--log-opts', sha], { cwd, env: { PATH: process.env.PATH, HOME: f.d }, timeoutMs: 60000 });
  expect(naive.status).toBe(0);
  const scan = await scanCommits({ worktree: cwd, base: null, sha });
  expect(scan.ok).toBe(false);
  expect(scan.ok ? [] : scan.hits.map(h => h.file)).toContain('cfg.txt');
  expect(JSON.stringify(scan)).not.toContain(TOKEN);
});

it.each([
  { name: '缺失', make: (f: F) => ({ binary: join(f.d, 'no-gitleaks') }), reason: /缺失或无法运行/ },
  { name: '超时', make: (f: F) => ({ binary: script(f, 'slow-leaks', '[ "$1" = version ] && { echo 8.30.1; exit 0; }\nsleep 8'), timeoutMs: 2000 }), reason: /^执行失败：扫密钥超时，没扫完，没推$/ },
  { name: '退出码 2', make: (f: F) => ({ binary: script(f, 'bad-leaks', '[ "$1" = version ] && { echo 8.30.1; exit 0; }\nexit 2') }), reason: /退出码 2/ },
  { name: '版本读不出', make: (f: F) => ({ binary: script(f, 'odd-leaks', 'echo garbled') }), reason: /版本读不出/ },
])('gitleaks $name → 不推、判失败', async ({ make, reason }) => {
  const f = fixture('commit');
  const remote = bare(f);
  mandate(f);
  const ex = executor(f, { gitleaks: make(f) });
  const card = await toCard(f);
  expect((await approve(f, card.id)).status).toBe(200);
  const text = await f.runner.execute(execEffect(f, card.id));
  expect(text).toMatch(/^执行失败：/);
  expect(text).toMatch(reason);
  expect(remote.refs()).toBe('');
  expect(ex.pushes()).toHaveLength(0);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
});

it.skipIf(!hasCommand('gitleaks'))('批准后分支又多 1 个提交 → 卡 expired、不推、按新提交重出卡；旧 effect 重放不执行', async () => {
  const f = fixture('commit');
  const remote = bare(f);
  mandate(f);
  const ex = executor(f);
  const card = await toCard(f);
  expect((await approve(f, card.id)).status).toBe(200);
  const cwd = present(session(f).cwd);
  writeFileSync(join(cwd, 'late.txt'), 'late\n');
  g(cwd, ['add', 'late.txt']); g(cwd, ['commit', '-q', '-m', 'late commit']);
  const effect = execEffect(f, card.id);
  expect(await f.runner.execute(effect)).toBe('批准之后分支又有新提交，这张卡作废，元重新出卡');
  expect(approvalRow(f, card.id).status).toBe('expired');
  expect(remote.refs()).toBe('');
  expect(ex.pushes()).toHaveLength(0);
  const fresh = present(pending(f));
  expect(fresh.id).not.toBe(card.id);
  expect(pushOf(fresh)?.sha).toBe(head(f));
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval').map(i => i.approval?.id)).toEqual([fresh.id]);
  expect(await f.runner.execute(effect)).toBe('这张卡已作废，没有执行');
  expect(ex.pushes()).toHaveLength(0);
  // 新卡批准后照常推新提交。
  expect((await approve(f, fresh.id)).status).toBe(200);
  expect(await f.runner.execute(execEffect(f, fresh.id))).toContain('远端已核实');
  expect(remote.refs()).toBe(`${head(f)} refs/heads/${present(session(f).branch)}`);
  expect(ex.pushes()).toHaveLength(1);
});

it.skipIf(!hasCommand('gitleaks')).each(['husky', 'git-hooks'])('%s：仓库里的 pre-push 钩子推送时不运行', async (kind) => {
  const f = fixture('commit');
  const marker = join(f.d, `hook-ran-${kind}`);
  const hook = `#!/bin/sh\ntouch '${marker}'\n`;
  if (kind === 'husky') {
    mkdirSync(join(f.repo, '.husky'));
    writeFileSync(join(f.repo, '.husky/pre-push'), hook); chmodSync(join(f.repo, '.husky/pre-push'), 0o755);
    g(f.repo, ['add', '.husky']); g(f.repo, ['commit', '-q', '-m', 'husky']);
    execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: f.repo });
  } else {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: f.repo, encoding: 'utf8' }).trim();
    mkdirSync(join(common, 'hooks'), { recursive: true });
    writeFileSync(join(common, 'hooks/pre-push'), hook); chmodSync(join(common, 'hooks/pre-push'), 0o755);
  }
  const remote = bare(f);
  mandate(f);
  const ex = executor(f);
  const card = await toCard(f);
  // 反例自检：不加 core 的参数，钩子确实会跑。
  execFileSync('git', ['hook', 'run', 'pre-push'], { cwd: present(session(f).cwd), stdio: 'ignore' });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  expect((await approve(f, card.id)).status).toBe(200);
  expect(await f.runner.execute(execEffect(f, card.id))).toContain('远端已核实');
  expect(remote.refs()).toContain(head(f));
  expect(ex.pushes()).toHaveLength(1);
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(!hasCommand('gitleaks')).each([
  { name: '推完 sha 不符', at: 'after', result: (ref: string) => ({ status: 0, stdout: `${'0'.repeat(40)}\t${ref}\n`, stderr: '', timedOut: false }), reason: '推完核实远端没对上，不算推成', pushed: true },
  { name: '推完读不到', at: 'after', result: () => ({ status: 128, stdout: '', stderr: 'fatal: could not read from remote', timedOut: false }), reason: '推完远端读不到，不算推成', pushed: true },
  { name: '推完超时', at: 'after', result: () => ({ status: null, stdout: '', stderr: '', timedOut: true }), reason: '推完查远端超时，不算推成', pushed: true },
  { name: '推前读不到', at: 'before', result: () => ({ status: 128, stdout: '', stderr: 'fatal: could not read from remote', timedOut: false }), reason: '推之前远端读不到，没推', pushed: false },
])('ls-remote $name → Ticket 不 done、出告警', async ({ at, result, reason, pushed }) => {
  const f = fixture('commit');
  const remote = bare(f);
  mandate(f);
  let seen = 0;
  const ex = executor(f, {
    intercept: (args) => {
      if (args[2] !== 'ls-remote') return undefined;
      seen++;
      return (at === 'before' ? seen === 1 : seen === 2) ? result(args.at(-1) ?? '') : undefined;
    },
  });
  const card = await toCard(f);
  expect((await approve(f, card.id)).status).toBe(200);
  expect(await f.runner.execute(execEffect(f, card.id))).toBe(`执行失败：${reason}`);
  expect(ex.pushes()).toHaveLength(pushed ? 1 : 0);
  expect(remote.refs()).toBe(pushed ? `${head(f)} refs/heads/${present(session(f).branch)}` : '');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(listInbox(f.ledger).find(i => i.id === `approval-exec:${card.id}`)?.kind).toBe('alert');
  expect(pushEvents(f)).toEqual([expect.objectContaining({ pushed, verified: false })]);
  expect(facts(f).some(x => x.result.includes('远端已核实'))).toBe(false);
});

it.each(['remote', 'ref', 'sha'])('nonce 摘要绑定 push.%s：签发后改了就批不了', async (field) => {
  const f = fixture('commit');
  bare(f);
  mandate(f);
  executor(f);
  const card = await toCard(f);
  const n = await nonce(f, card.id);
  const value = field === 'sha' ? '0'.repeat(40) : field === 'ref' ? 'refs/heads/main' : 'other';
  f.ledger.db.prepare(`UPDATE approvals SET detail=json_set(detail,'$.push.${field}',?) WHERE id=?`).run(value, card.id);
  expect((await approve(f, card.id, n.nonce)).status).toBe(409);
  expect(approvalRow(f, card.id).status).toBe('pending');
  f.ledger.db.prepare('UPDATE approvals SET detail=? WHERE id=?').run(card.detail, card.id);
  expect((await approve(f, card.id)).status).toBe(200);
});

it('push_branch_preapprove：按 realpath 匹配，默认 false；remote 只能是远端名；precheck 只在预批时带 preapproved', () => {
  const f = fixture('commit');
  const link = join(f.d, 'repo-link');
  symlinkSync(f.repo, link);
  const parse = (push: unknown) => testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { push });
  expect(testWorkers({}).push).toEqual({});
  expect(repoPush(parse({}), f.repo)).toEqual({ remote: 'origin', preapprove: false });
  expect(repoPush(parse({ [link]: {} }), f.repo)).toEqual({ remote: 'origin', preapprove: false });
  expect(repoPush(parse({ [link]: { remote: 'up', preapprove: true } }), realpathSync(f.repo))).toEqual({ remote: 'up', preapprove: true });
  expect(repoPush(parse({ [join(f.d, 'gone')]: { preapprove: true } }), f.repo)).toEqual({ remote: 'origin', preapprove: false });
  expect(repoPush(parse({ [f.repo]: { preapprove: true } }), join(f.d, 'missing'))).toEqual({ remote: 'origin', preapprove: false });
  expect(() => parse({ 'relative/repo': { preapprove: true } })).toThrow();
  expect(() => parse({ [f.repo]: { remote: '--upload-pack=x' } })).toThrow();
  expect(() => parse({ [f.repo]: { remote: 'a b' } })).toThrow();
  expect(() => parse({ [f.repo]: { preapprove: true, extra: 1 } })).toThrow();
  const on = precheck({ worker: 'fake', repo: f.repo, actions: ['local_commit', 'push'] }, parse({ [link]: { remote: 'up', preapprove: true } }));
  expect(on).toMatchObject({ ok: true, needsApproval: ['push'], preapproved: ['push'], pushRemote: 'up' });
  const off = precheck({ worker: 'fake', repo: f.repo, actions: ['local_commit', 'push'] }, parse({}));
  expect(off).toMatchObject({ ok: true, needsApproval: ['push'] });
  expect(off.ok && off.preapproved).toBeFalsy();
  const noPush = precheck({ worker: 'fake', repo: f.repo, actions: ['local_commit'] }, parse({ [f.repo]: { preapprove: true } }));
  expect(noPush.ok && noPush.preapproved).toBeFalsy();
});
