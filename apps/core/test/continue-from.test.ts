import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { git } from '../src/workers/worktree.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { PLAIN_RULES, PLAIN_RULES_SUBAGENT } from '../src/workers/task-dir.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { present, waitFor, testWorkers } from './helpers.ts';
// 接着上一单做：真 git 临时仓库 + 进程内假工人，派活走 dispatch_task 工具。
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const ident = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
const commitFile = (cwd: string, file: string, msg: string) => { writeFileSync(join(cwd, file), msg); git(cwd, ['add', file]); git(cwd, [...ident, 'commit', '-m', msg]); };
function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-cont-')); initDataDir(d);
  const mkRepo = (name: string) => { const r = join(d, name); mkdirSync(r); git(r, ['init']); git(r, [...ident, 'commit', '--allow-empty', '-m', 'init']); return r; };
  const repo = mkRepo('repo'); const other = mkRepo('other');
  const ledger = new Ledger(d); const tickets = new Tickets(ledger); const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  workers.repo_test_commands = { [repo]: 'fake test', [other]: 'fake test' };
  // 这里的工人不写测试；豁免后只核实提交和干净，不会停在「没证明」。
  workers.repo_test_exempt = { [repo]: '本测试不写测试文件', [other]: '本测试不写测试文件' };
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async () => ({ result: 'pass', exitCode: 0, outputTail: 'ok' }));
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  let turn = 0;
  const dispatch = async (args: Record<string, unknown>) => (await present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `cont:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {} })
    .find(t => t.name === 'dispatch_task')).execute('d', { worker: 'fake', ...args })).details as { ok: boolean; ticket_id: string; code?: string; reason?: string };
  const ids = new Set<string>();
  const dispatchOk = async (args: Record<string, unknown>) => { const r = await dispatch(args); expect(r.ok).toBe(true); ids.add(r.ticket_id); return r.ticket_id; };
  const start = async () => { const e = ledger.db.prepare("SELECT * FROM effects WHERE status='pending' ORDER BY rowid LIMIT 1").get() as Effect; await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return present(inputs.at(-1)); };
  const finish = async (id: string, lastMessage = 'done') => { present(results.at(-1))({ stopReason: 'end_turn', lastMessage }); await waitFor(() => tickets.get(id)?.status === 'ended'); };
  const session = (id: string) => ledger.db.prepare('SELECT s.* FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1').get(id) as { cwd: string; branch: string; baseline: string };
  const mandate = (id: string) => JSON.parse(present(tickets.get(id)).mandate) as Record<string, unknown>;
  const count = () => (ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get() as { n: number }).n;
  cleanup.push(async () => { await runner.close(); ledger.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });
  return { d, repo, other, ledger, tickets, inputs, dispatch, dispatchOk, start, finish, session, mandate, count, tipOf: (branch: string) => git(repo, ['rev-parse', `refs/heads/${branch}`]) };
}
const task = (repo: string, extra: Record<string, unknown> = {}) => ({ title: '第二单', goal: '接着做', repo, ...extra });
// A 做完：任务分支上有一个提交 a.txt。
async function aDone(f: ReturnType<typeof fixture>) {
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  const input = await f.start(); commitFile(input.cwd, 'a.txt', 'A 的提交'); await f.finish(a);
  return { a, branch: f.session(a).branch };
}

it('接着做：派活成功，Mandate 里带上一单的票号、任务名和分支', async () => {
  const f = fixture(); const { a, branch } = await aDone(f);
  const b = await f.dispatchOk(task(f.repo, { continue_from: a }));
  expect(f.mandate(b).continue_from).toEqual({ ticket_id: a, title: '第一单', branch });
});
it('接着做：新单工作目录里有上一单的提交和文件，基线是开工那一刻上一单的分支顶端', async () => {
  const f = fixture(); const { a, branch } = await aDone(f);
  const b = await f.dispatchOk(task(f.repo, { continue_from: a }));
  const input = await f.start(); const s = f.session(b);
  expect(git(input.cwd, ['log', '--format=%s'])).toContain('A 的提交');
  expect(existsSync(join(input.cwd, 'a.txt'))).toBe(true);
  expect(s.baseline).toBe(f.tipOf(branch));
  expect(s.baseline).not.toBe(git(f.repo, ['rev-parse', 'HEAD']));
});
it('接着做：新单自己再提交后结束，核实 new_commit 通过，汇报的 git_log 只有它自己的提交', async () => {
  const f = fixture(); const { a } = await aDone(f);
  const b = await f.dispatchOk(task(f.repo, { continue_from: a }));
  const input = await f.start(); commitFile(input.cwd, 'b.txt', 'B 的提交'); await f.finish(b);
  const body = JSON.parse(present(f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(b) as { body: string }).body) as { verification: { criterion: string; status: string }[]; git_log: string };
  expect(body.verification.find(v => v.criterion === 'new_commit')?.status).toBe('pass');
  expect(body.git_log).toContain('B 的提交'); expect(body.git_log).not.toContain('A 的提交');
  expect(f.tickets.get(b)).toMatchObject({ status: 'ended', outcome: 'done' });
});
it('给工人的提示词：接着做的单有那句话（在位置说明之后），不接着做的没有', async () => {
  const f = fixture(); const { a } = await aDone(f);
  await f.dispatchOk(task(f.repo, { continue_from: a })); const withFrom = await f.start();
  expect(withFrom.prompt.includes('\n这单从「第一单」的分支接着做，那一单的改动已经在你的工作目录里。')).toBe(true);
  await f.dispatchOk({ title: '第三单', goal: '另起', repo: f.repo }); const without = await f.start();
  expect(without.prompt).not.toContain('接着做，那一单的改动');
});
it('给工人的提示词：第一行是本单自己的工作目录和分支，接着做的单和上一单不同；没仓库的单只写任务目录', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  const ia = await f.start(); commitFile(ia.cwd, 'a.txt', 'A 的提交'); await f.finish(a);
  const sa = f.session(a);
  expect(ia.prompt.startsWith(`你的工作目录是 ${ia.cwd}，本单分支 ${sa.branch}，只在这里改和提交。\n`)).toBe(true);
  const b = await f.dispatchOk(task(f.repo, { continue_from: a }));
  const ib = await f.start(); const sb = f.session(b);
  expect(sb.branch).not.toBe(sa.branch); expect(ib.cwd).not.toBe(ia.cwd);
  expect(ib.prompt.startsWith(`你的工作目录是 ${ib.cwd}，本单分支 ${sb.branch}，只在这里改和提交。\n这单从「第一单」的分支接着做`)).toBe(true);
  expect(ib.prompt.split('\n')[0]).not.toContain(ia.cwd);
  const c = await f.dispatchOk({ title: '调研', goal: '写成文档' }); const ic = await f.start();
  expect(ic.prompt.startsWith(`你的工作目录是 ${ic.cwd}，只在这里改。\n`)).toBe(true);
  expect(ic.prompt.split('\n')[0]).not.toMatch(/分支|提交/);
  expect(f.session(c).branch).toBeNull();
});
it('票号不存在：拒绝 continue_unknown，账本里不多票', async () => {
  const f = fixture(); const before = f.count();
  expect(await f.dispatch(task(f.repo, { continue_from: 'tkt-nope' }))).toMatchObject({ ok: false, code: 'continue_unknown' });
  expect(f.count()).toBe(before);
});
it('上一单还没开工：拒绝 continue_no_branch；上一单不带仓库、新单却带 repo：拒绝 continue_other_repo', async () => {
  const f = fixture();
  const unstarted = await f.dispatchOk({ title: '没开工', goal: 'g', repo: f.repo });
  expect(await f.dispatch(task(f.repo, { continue_from: unstarted }))).toMatchObject({ ok: false, code: 'continue_no_branch' });
  const noRepo = await f.dispatchOk({ title: '不带仓库', goal: 'g' });
  expect(await f.dispatch(task(f.repo, { continue_from: noRepo }))).toMatchObject({ ok: false, code: 'continue_other_repo' });
});
it('仓库对不上：上一单在 X、新单派到 Y 或不带 repo，拒绝 continue_other_repo 且原因里有 X 的路径', async () => {
  const f = fixture(); const { a } = await aDone(f);
  for (const args of [task(f.other, { continue_from: a }), { title: '第二单', goal: 'g', continue_from: a }]) {
    const r = await f.dispatch(args);
    expect(r).toMatchObject({ ok: false, code: 'continue_other_repo' }); expect(r.reason).toContain(f.repo);
  }
});
it('上一单的任务分支已经被删：拒绝 continue_branch_gone', async () => {
  const f = fixture(); const { a, branch } = await aDone(f);
  git(f.repo, ['worktree', 'remove', '--force', f.session(a).cwd]); git(f.repo, ['branch', '-D', branch]);
  expect(await f.dispatch(task(f.repo, { continue_from: a }))).toMatchObject({ ok: false, code: 'continue_branch_gone' });
});
it('不带 continue_from：Mandate 里没有，基线是仓库 HEAD', async () => {
  const f = fixture(); await aDone(f);
  const b = await f.dispatchOk(task(f.repo)); await f.start();
  expect(f.mandate(b)).not.toHaveProperty('continue_from');
  expect(f.session(b).baseline).toBe(git(f.repo, ['rev-parse', 'HEAD']));
});
it('代码任务的提示词里有「目标之外顺手改了什么、发现了什么在汇报里说」，且在交代的版式之前', async () => {
  const f = fixture(); await f.dispatchOk({ title: '第一单', goal: 'g', repo: f.repo }); const { prompt } = await f.start();
  const w = '任务目标之外顺手改了什么、发现了什么，在汇报里说'; const end = prompt.indexOf('最后一条消息是写给主人看的交代');
  expect(end).toBeGreaterThan(0); expect(prompt).toContain(w); expect(prompt.indexOf(w)).toBeLessThan(end);
});
it('不碰仓库的任务规矩里也有「只做任务目标里要的，没要求的别多做」', () => {
  expect(PLAIN_RULES).toContain('只做任务目标里要的，没要求的别多做');
  expect(PLAIN_RULES_SUBAGENT).toContain('只做任务目标里要的，没要求的别多做');
});
it('工人在「要主人知道的」里写了另外发现：给主人的汇报里「工人说」能看到', async () => {
  const f = fixture(); const a = await f.dispatchOk({ title: '第一单', goal: 'g', repo: f.repo });
  const input = await f.start(); commitFile(input.cwd, 'a.txt', 'A 的提交');
  await f.finish(a, '做了什么：改了函数\n没做什么：无\n怎么验的：跑了测试\n要主人知道的：另外发现：登录页的校验有个旧问题');
  stageReports(f.ledger, Date.now());
  const text = (f.ledger.db.prepare('SELECT text FROM report_batches ORDER BY rowid').all() as { text: string }[]).map(r => r.text).join('\n');
  expect(text).toContain('工人说'); expect(text).toContain('另外发现：登录页的校验有个旧问题');
});
