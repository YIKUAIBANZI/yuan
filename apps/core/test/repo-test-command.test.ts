// 第一次真跑：仓库没配测试命令时，工人自己跑过 npm test，核实这边却写「未跑测试」，两句打架；
// 派活时把仓库上一层当成仓库，拿到的是 git 的英文原话。
import { exec } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { TESTS_NOT_RUN_TEXT, type WorkerResult, type WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { planReport, statusText } from '../src/ledger/reports.ts';
import { labelWorkerResult, normalizeTestsNotRunText } from '../src/ledger/worker-results.ts';
import { precheck } from '../src/policy/precheck.ts';
import { initDataDir } from '../src/init.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { repoTestCommand } from '../src/workers/registry.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { git } from '../src/workers/worktree.ts';
import { present, waitFor, testWorkers, hasCommand } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const commit = (cwd: string, message = 'work') => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', message]);
const addFixAndTest = (cwd: string) => { writeFileSync(join(cwd, 'fix.txt'), 'x'); writeFileSync(join(cwd, 'fix.test.js'), 't'); git(cwd, ['add', '.']); commit(cwd); };
// 有 fix.txt 才过：改动前失败、改动后通过。
const FIX_SCRIPT = `node -e "process.exit(require('fs').existsSync('fix.txt')?0:1)"`;
const NPM_PLACEHOLDER = 'echo "Error: no test specified" && exit 1';

function setup(pkg?: object, files: Record<string, string> = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-repo-test-')); initDataDir(d);
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']);
  if (pkg) { writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg)); git(repo, ['add', '.']); }
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, name)), { recursive: true }); writeFileSync(join(repo, name), text); git(repo, ['add', name]); }
  commit(repo, 'base');
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  cleanup.push(async () => { rmSync(d, { recursive: true, force: true }); });
  return { d, repo, workers };
}

// 核实真的在 worktree 里跑命令（不进沙盒，沙盒另有真 srt 测试），记下跑的是哪条。
const commands: string[] = [];
const realRun: typeof runSandboxedTest = async ({ command, cwd }) => {
  commands.push(command);
  const r = await promisify(exec)(command, { cwd, env: { PATH: process.env.PATH } }).then(() => ({ code: 0 }), (e: { code: number }) => ({ code: e.code }));
  return { result: r.code === 0 ? 'pass' : 'fail', exitCode: r.code, outputTail: '' };
};

// work：工人在 worktree 里做的事；默认只提交一个空提交。
async function runTicket(s: ReturnType<typeof setup>, work: (cwd: string) => void = commit) {
  const checked = precheck({ worker: 'fake', repo: s.repo }, s.workers); if (!checked.ok) throw new Error(checked.reason);
  const ledger = new Ledger(s.d); const tickets = new Tickets(ledger);
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: s.d, workers: s.workers, env: { PATH: process.env.PATH, HOME: s.d }, runTest: vi.fn(realRun), emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, adapter: { start: async (input) => {
    inputs.push(input); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ticket = tickets.dispatch('dispatch:npm', { ...checked, title: 'npm', goal: 'goal', repo: s.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); ledger.close(); });
  await runner.execute(ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as never);
  work(present(inputs.at(-1)).cwd);
  const a = present(tickets.latest(ticket.id)); present(results.at(-1))({ stopReason: 'end_turn', lastMessage: 'npm test 13/13 通过' });
  await waitFor(() => ['completed', 'stopped'].includes(tickets.assignment(a.id).status));
  return { checked, ticket: present(tickets.get(ticket.id)), mandate: JSON.parse(present(tickets.get(ticket.id)).mandate) as Record<string, unknown> };
}

it.skipIf(!hasCommand('npm')).each([
  { label: '改动前失败、改动后通过', script: FIX_SCRIPT, outcome: 'done' },
  { label: '改动后也不过', script: 'node -e "process.exit(1)"', outcome: null },
])('没配测试命令、package.json 有 scripts.test：核实只跑工人的测试文件（npm test -- 文件），$label', async ({ script, outcome }) => {
  commands.length = 0;
  const run = await runTicket(setup({ name: 'x', scripts: { test: script } }), addFixAndTest);
  expect(run.checked).toMatchObject({ completion: ['new_commit', 'clean_tree', 'tests_prove'] }); expect(run.checked).not.toHaveProperty('testsNotRun');
  expect(run.mandate).not.toHaveProperty('tests_not_run');
  expect(commands[0]).toBe("npm test -- 'fix.test.js'");
  expect(run.ticket.outcome).toBe(outcome);
});

it.each([
  { label: 'npm 初始化的占位脚本', pkg: { name: 'x', scripts: { test: NPM_PLACEHOLDER } } },
  { label: '空的 scripts.test', pkg: { name: 'x', scripts: { test: '  ' } } },
  { label: '没有 scripts', pkg: { name: 'x' } },
  { label: '没有 package.json', pkg: undefined },
])('$label：照旧不跑，汇报用新措辞', ({ pkg }) => {
  const s = setup(pkg);
  expect(precheck({ worker: 'fake', repo: s.repo }, s.workers)).toMatchObject({ ok: true, completion: ['new_commit', 'clean_tree', 'tests_prove'], testsNotRun: true });
  expect(precheck({ worker: 'fake', repo: s.repo, completion: ['tests_pass'] }, s.workers)).toMatchObject({ ok: false, code: 'test_command_missing' });
});

it('workers.yaml 配了的照旧用配的那条；豁免的照旧不跑', async () => {
  commands.length = 0;
  const s = setup({ name: 'x', scripts: { test: 'node -e "process.exit(1)"' } });
  s.workers.repo_test_commands = { [s.repo]: 'true' };
  // 配了命令：用配的那条跑工人的测试文件；always-pass 的命令改动前也过，所以交 Banz。
  const run = await runTicket(s, addFixAndTest);
  expect(commands[0]).toBe("true 'fix.test.js'"); expect(run.ticket.outcome).toBeNull(); expect(run.ticket.status).toBe('waiting_user');
  const e = setup({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } });
  e.workers.repo_test_exempt = { [e.repo]: '沙盒不能监听端口' };
  expect(precheck({ worker: 'fake', repo: e.repo }, e.workers)).toMatchObject({ ok: true, completion: ['new_commit', 'clean_tree'], testsNotRun: true, testsExemptReason: '沙盒不能监听端口' });
});

it('把仓库的上一层派出去：被拒，原因是中文，并点出下面的仓库', () => {
  const s = setup();
  for (const name of ['b', 'c', 'd']) { const r = join(s.d, name); mkdirSync(r); git(r, ['init']); }
  mkdirSync(join(s.d, 'plain'));
  const value = precheck({ worker: 'fake', repo: s.d }, s.workers);
  expect(value).toMatchObject({ ok: false, code: 'repo_rejected' });
  const reason = value.ok ? '' : value.reason;
  expect(reason).toContain('这个路径不是 git 仓库的根目录'); expect(reason).not.toMatch(/fatal|not a git/);
  const real = realpathSync(s.d);
  const listed = ['b', 'c', 'd', 'repo'].map(n => join(real, n)).filter(p => reason.includes(p));
  expect(listed).toHaveLength(3); expect(reason).not.toContain(join(real, 'plain'));
  const lone = mkdtempSync(join(tmpdir(), 'yuan-lone-')); cleanup.push(async () => { rmSync(lone, { recursive: true, force: true }); });
  const none = precheck({ worker: 'fake', repo: lone }, s.workers);
  expect(none).toEqual({ ok: false, code: 'repo_rejected', reason: `这个路径不是 git 仓库的根目录：${realpathSync(lone)}` });
});

it('汇报那一行：没跑测试的新措辞；旧账本里的旧文字读出来也是新措辞', () => {
  expect(TESTS_NOT_RUN_TEXT).toBe('核实没跑测试（仓库没有测试命令）');
  const task = { id: 't', title: '加减法', status: 'ended' as const, outcome: 'done' as const, report_mode: 'phase' as const };
  expect(statusText({ ...task, tests_not_run: TESTS_NOT_RUN_TEXT })).toBe(`完成了；${TESTS_NOT_RUN_TEXT}`);
  const old = '未跑测试（仓库未配置）';
  expect(normalizeTestsNotRunText(old)).toBe(TESTS_NOT_RUN_TEXT);
  expect(normalizeTestsNotRunText(`未跑测试（${old}）`)).toBe(TESTS_NOT_RUN_TEXT);
  expect(planReport([{ ...task, tests_not_run: old }], [{ id: 1, ticket_id: 't', category: 'done', at: 0 }], 0, 1)?.text).toBe(`1 个任务：加减法 完成了；${TESTS_NOT_RUN_TEXT}。`);
  expect(JSON.parse(labelWorkerResult(JSON.stringify({ tests_not_run: old })))).toEqual({ tests_not_run: TESTS_NOT_RUN_TEXT });
});

// ---- Python 仓库 ----
const PASS = 'import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n';
const FAIL = PASS.replace('assertTrue(True)', 'assertTrue(False)');
const PYTEST = 'def test_ok():\n    assert True\n';
const cmd = (s: ReturnType<typeof setup>) => repoTestCommand(s.workers, s.repo);

// python.org 装的没有 python3。
const PY = platform.shell.python;
it.each<{ label: string; files: Record<string, string>; expected: string | undefined }>([
  { label: 'tests/ 是包', files: { 'tests/__init__.py': '', 'tests/test_a.py': PASS }, expected: `${PY} -m unittest discover -s tests -t .` },
  { label: 'tests/ 不是包', files: { 'tests/test_a.py': PASS }, expected: `${PY} -m unittest discover -s tests` },
  { label: 'test/ 不是包', files: { 'test/test_a.py': PASS }, expected: `${PY} -m unittest discover -s test` },
  { label: 'test/ 是包', files: { 'test/__init__.py': '', 'test/test_a.py': PASS }, expected: `${PY} -m unittest discover -s test -t .` },
  { label: '根目录 test_*.py', files: { 'test_a.py': PASS }, expected: `${PY} -m unittest discover -p "test_*.py"` },
  { label: '根目录 *_test.py', files: { 'a_test.py': PASS }, expected: `${PY} -m unittest discover -p "*_test.py"` },
  { label: '纯 pytest 写法', files: { 'tests/test_a.py': PYTEST }, expected: undefined },
  { label: '根目录纯 pytest 写法', files: { 'test_a.py': PYTEST }, expected: undefined },
])('Python 仓库，$label：核实命令是 $expected', ({ files, expected }) => {
  expect(cmd(setup(undefined, files))).toBe(expected);
});

it('有真的 npm test、同时有 Python 测试：npm 优先', () => {
  expect(cmd(setup({ name: 'x', scripts: { test: 'node -e "process.exit(0)"' } }, { 'tests/test_a.py': PASS }))).toBe('npm test');
});

it('workers.yaml 配了命令的，Python 仓库也用配的那条；豁免的照旧不跑', () => {
  const s = setup(undefined, { 'tests/test_a.py': PASS });
  s.workers.repo_test_commands = { [s.repo]: 'make check' };
  expect(cmd(s)).toBe('make check');
  const e = setup(undefined, { 'tests/__init__.py': '', 'tests/test_a.py': PASS });
  e.workers.repo_test_exempt = { [e.repo]: '没有 python' };
  expect(precheck({ worker: 'fake', repo: e.repo }, e.workers)).toMatchObject({ ok: true, completion: ['new_commit', 'clean_tree'], testsNotRun: true, testsExemptReason: '没有 python' });
});

const sh = (command: string, cwd: string) => promisify(exec)(command, { cwd }).then(() => 0, (e: { code: number }) => e.code);

it.each<{ label: string; files: Record<string, string>; bad: string }>([
  { label: '包式 tests/', files: { 'tests/__init__.py': '', 'tests/test_a.py': PASS }, bad: 'tests/test_bad.py' },
  { label: '非包 tests/', files: { 'tests/test_a.py': PASS }, bad: 'tests/test_bad.py' },
])('Python $label：返回的命令真能跑，全过退出码 0，加一条必挂的测试就非 0', async ({ files, bad }) => {
  const s = setup(undefined, files);
  const c = cmd(s) as string;
  expect(await sh(c, s.repo)).toBe(0);
  writeFileSync(join(s.repo, bad), FAIL);
  expect(await sh(c, s.repo)).not.toBe(0);
});

it.skipIf(!hasCommand('npm'))('真实夹具 webauth：核实命令在里面跑过，退出码 0', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/webauth/', import.meta.url));
  const s = setup();
  cpSync(fixture, s.repo, { recursive: true });
  const c = cmd(s);
  expect(c).toBeDefined();
  expect(await sh(c as string, s.repo)).toBe(0);
});

it('Python 仓库（包式 tests/）没配命令：完成标准带 tests_prove，不记没跑测试；纯 pytest 仓库记没跑、显式要求 tests_pass 被拒', () => {
  const py = setup(undefined, { 'tests/__init__.py': '', 'tests/test_a.py': PASS });
  const ok = precheck({ worker: 'fake', repo: py.repo }, py.workers);
  expect(ok).toMatchObject({ ok: true, completion: ['new_commit', 'clean_tree', 'tests_prove'] }); expect(ok).not.toHaveProperty('testsNotRun');
  const pt = setup(undefined, { 'tests/test_a.py': PYTEST });
  expect(precheck({ worker: 'fake', repo: pt.repo }, pt.workers)).toMatchObject({ ok: true, completion: ['new_commit', 'clean_tree', 'tests_prove'], testsNotRun: true });
  expect(precheck({ worker: 'fake', repo: pt.repo, completion: ['tests_pass'] }, pt.workers)).toMatchObject({ ok: false, code: 'test_command_missing' });
});
