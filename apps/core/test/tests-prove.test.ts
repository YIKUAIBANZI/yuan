// 代码单怎么算做完：工人加或改的测试，改动前失败、改动后通过（tests_prove），以及交付后元看一遍的判官。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { initDataDir } from '../src/init.ts';
import { precheck } from '../src/policy/precheck.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { scopedTestCommand, verifyCompletion } from '../src/workers/completion.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest, SandboxedTestResult } from '../src/workers/srt.ts';
import { git } from '../src/workers/worktree.ts';
import { readDeliveryNotes } from '../src/verify/judge.ts';
import { resultCard } from '../src/ui/result-card.ts';
import { present, testConfig, testWorkers, waitFor, hasCommand } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

// 判官的那一次模型请求：只换掉最底下的调用，judge.ts 自己照常跑。
const model = vi.hoisted(() => ({ complete: vi.fn<(ask: { system: string; prompt: string }) => Promise<string>>() }));
vi.mock('../src/memory/llm.ts', async (original) => ({ ...await original<typeof import('../src/memory/llm.ts')>(),
  askJSON: async (o: { system: string; prompt: string; parse: (v: unknown) => unknown }) => o.parse(JSON.parse(await model.complete(o))) }));

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
beforeEach(() => { model.complete.mockReset(); });
const commit = (cwd: string, message = 'work') => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', message]);
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } git(cwd, ['add', '-A']); };

// 有 fix.txt 且内容是 fixed 才过：改动前（没有 fix.txt）失败、改动后通过。
const FIX_TEST = "sh -c 'grep -q fixed fix.txt'";
const runReal = (cwd: string, extraEnv: Record<string, string> = {}) => async (command: string): Promise<SandboxedTestResult> => {
  const r = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...extraEnv } });
  return { result: r.status === 0 ? 'pass' : 'fail', exitCode: r.status, outputTail: `${r.stdout}${r.stderr}` };
};

it('scopedTestCommand：只有 npm 脚本加 --，pnpm/yarn/vitest 直接接文件，unittest discover 换成点名文件，单引号安全', () => {
  const files = ['a.test.ts', 'b.test.ts'];
  for (const c of ['npm test', 'npm t', 'npm run test:unit', 'npm run-script test', 'npm --silent test']) expect(scopedTestCommand(c, files)).toBe(`${c} -- 'a.test.ts' 'b.test.ts'`);
  for (const c of ['pnpm test', 'pnpm t', 'pnpm run test:unit', 'pnpm --silent test', 'yarn test', 'yarn run test:unit']) expect(scopedTestCommand(c, files)).toBe(`${c} 'a.test.ts' 'b.test.ts'`);
  expect(scopedTestCommand('vitest run', files)).toBe("vitest run 'a.test.ts' 'b.test.ts'");
  expect(scopedTestCommand('python3 -m unittest discover -s tests', ['a.py', 'b.py'])).toBe("python3 -m unittest 'a.py' 'b.py'");
  expect(scopedTestCommand("npm test", ["it's.test.ts"])).toBe(`npm test -- 'it'\\''s.test.ts'`);
  const r = spawnSync('sh', ['-c', `printf %s ${scopedTestCommand('', ["it's $(x).test.ts"]).trim()}`], { encoding: 'utf8' });
  expect(r.stdout).toBe("it's $(x).test.ts");
});

// 真 git 仓库：基线有 mod.txt、del.txt；工人那次提交 加 fix.txt、改 mod.txt、删 del.txt，再带上 testFiles。
function repoWith(work: (cwd: string) => void, files: Record<string, string> = { 'mod.txt': 'old\n', 'del.txt': 'gone\n', 'keep.txt': 'k\n' }) {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prove-')); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-q', '-b', 'main']); put(cwd, files); commit(cwd, 'base'); const baseline = git(cwd, ['rev-parse', 'HEAD']).trim();
  git(cwd, ['checkout', '-q', '-b', 'yuan/t']); work(cwd); commit(cwd);
  return { cwd, baseline };
}
const standardWork = (fix = 'fixed') => (cwd: string) => { put(cwd, { 'fix.txt': fix, 'mod.txt': 'new\n', 'fix.test.js': 't' }); rmSync(join(cwd, 'del.txt')); git(cwd, ['add', '-A']); };
async function prove(r: { cwd: string; baseline: string }, o: { testCommand?: string | undefined; run?: (command: string, timeoutMs: number) => Promise<SandboxedTestResult> } = {}) {
  const calls: { command: string; timeoutMs: number; hadFix: boolean }[] = [];
  const inner = runReal(r.cwd, { PYTHONDONTWRITEBYTECODE: '1' });
  const run = o.run ?? (async (command: string) => inner(command));
  const evidence = await verifyCompletion({ criteria: ['tests_prove'], cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand: 'testCommand' in o ? o.testCommand : FIX_TEST, signal: new AbortController().signal,
    run: (command, timeoutMs) => { calls.push({ command, timeoutMs, hadFix: existsSync(join(r.cwd, 'fix.txt')) }); return run(command, timeoutMs); } });
  return { v: present(evidence.verification[0]), evidence, calls };
}
const snapshot = (cwd: string) => ({ status: git(cwd, ['status', '--porcelain', '--untracked-files=all']), head: git(cwd, ['rev-parse', 'HEAD']), tracked: git(cwd, ['ls-files']), mod: readFileSync(join(cwd, 'mod.txt'), 'utf8'), fix: existsSync(join(cwd, 'fix.txt')) ? readFileSync(join(cwd, 'fix.txt'), 'utf8') : null, del: existsSync(join(cwd, 'del.txt')) });

// 本机没装 npm、pnpm 的跳过。
it.skipIf(!hasCommand('npm') || !hasCommand('pnpm')).each(['pnpm test', 'pnpm run test', 'npm test', 'npm run test'])('tests_prove：%s 配真实 Vitest，只跑两个改过的文件，不执行无关失败测试', async (testCommand) => {
  const vitest = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
  const packageManager = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { packageManager: string }).packageManager;
  const script = `node '${vitest.replaceAll("'", "'\\''")}' run --globals --maxWorkers=1 --no-file-parallelism --reporter=json --outputFile=report.json`;
  const files = ['selected one.test.js', "selected'two.test.js"];
  const test = "import { readFileSync } from 'node:fs'; test('修复值', () => expect(readFileSync('value.txt', 'utf8')).toBe('fixed'));";
  const r = repoWith((cwd) => put(cwd, { 'value.txt': 'fixed', ...Object.fromEntries(files.map((f) => [f, test])) }), {
    'value.txt': 'broken',
    '.gitignore': 'report.json\nnode_modules/\n',
    'package.json': JSON.stringify({ private: true, type: 'module', packageManager, scripts: { test: script } }),
    'unrelated.test.js': "throw new Error('不应执行无关文件');",
  });
  // Vitest 报的是真实路径；TMPDIR 在 /var/folders 下时和 r.cwd 差一层 /private。
  const reports: { testResults: { name: string; status: string }[] }[] = [];
  const real = runReal(r.cwd, process.env.COREPACK_HOME ? { COREPACK_HOME: process.env.COREPACK_HOME } : {});
  const { v, evidence, calls } = await prove(r, { testCommand, run: async (command) => {
    rmSync(join(r.cwd, 'report.json'), { force: true });
    const result = await real(command);
    reports.push(JSON.parse(readFileSync(join(r.cwd, 'report.json'), 'utf8')) as typeof reports[number]);
    return result;
  } });
  expect(reports[0]?.testResults.map((t) => t.name).sort()).toEqual(files.map((f) => join(realpathSync(r.cwd), f)).sort());
  expect(v).toMatchObject({ status: 'pass' });
  expect(calls).toHaveLength(2);
  expect(evidence.prove).toMatchObject({ files, head: { result: 'pass' }, base: { result: 'fail' } });
  expect(reports).toHaveLength(2);
  for (const [index, report] of reports.entries()) {
    expect(report.testResults.map((t) => t.name).sort()).toEqual(files.map((f) => join(realpathSync(r.cwd), f)).sort());
    expect(report.testResults.map((t) => t.status)).toEqual([index === 0 ? 'passed' : 'failed', index === 0 ? 'passed' : 'failed']);
  }
  expect(readFileSync(join(r.cwd, 'value.txt'), 'utf8')).toBe('fixed');
  expect(git(r.cwd, ['status', '--porcelain'])).toBe('');
});

it('tests_prove：改动前失败、改动后通过 → pass，跑完工作区和 HEAD 一模一样（改、加、删的非测试文件都复原）', async () => {
  const r = repoWith(standardWork()); const before = snapshot(r.cwd);
  const { v, calls, evidence } = await prove(r);
  expect(v).toMatchObject({ criterion: 'tests_prove', status: 'pass' });
  expect(calls.map(c => c.hadFix)).toEqual([true, false]); expect(calls[0]?.command).toBe(`${FIX_TEST} 'fix.test.js'`);
  expect(calls.every(c => c.timeoutMs <= 3 * 60 * 1000)).toBe(true);
  expect(evidence.prove).toMatchObject({ files: ['fix.test.js'], head: { result: 'pass' }, base: { result: 'fail' } });
  const after = snapshot(r.cwd); expect(after).toEqual(before); expect(after).toMatchObject({ status: '', mod: 'new\n', fix: 'fixed', del: false });
  expect(git(r.cwd, ['diff', 'HEAD', '--stat'])).toBe('');
});
it('tests_prove：工人的测试在改动后没过 → fail，只跑了一遍', async () => {
  const r = repoWith(standardWork('broken')); const { v, calls } = await prove(r);
  expect(v).toMatchObject({ status: 'fail', reason: expect.stringContaining('没过') }); expect(calls).toHaveLength(1); expect(snapshot(r.cwd).status).toBe('');
});
it('tests_prove：改动前测试也能过 → unknown 没证明，工作区照样复原', async () => {
  const r = repoWith(standardWork()); const before = snapshot(r.cwd);
  const { v, calls } = await prove(r, { testCommand: 'true' });
  expect(v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没证明') }); expect(calls).toHaveLength(2); expect(snapshot(r.cwd)).toEqual(before);
});
it('tests_prove：没有加或改测试 → unknown，一遍都不跑', async () => {
  const r = repoWith((cwd) => put(cwd, { 'fix.txt': 'fixed' })); const { v, calls } = await prove(r);
  expect(v).toMatchObject({ status: 'unknown', reason: '没证明：工人没有加或改测试' }); expect(calls).toHaveLength(0);
});
it('tests_prove：没有测试命令 → unknown；.py 不是 unittest 也一样', async () => {
  const js = repoWith(standardWork()); const a = await prove(js, { testCommand: undefined });
  expect(a.v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没证明') }); expect(a.calls).toHaveLength(0);
  const py = repoWith((cwd) => put(cwd, { 'fix.txt': 'fixed', '_tools/test_x.py': 'def test_x():\n    assert True\n' })); const b = await prove(py, { testCommand: undefined });
  expect(b.v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没证明') }); expect(b.calls).toHaveLength(0);
});
it('tests_prove：没有测试命令，工人在非标准目录写了 unittest 的 test_*.py，改动前失败、改动后通过 → pass', async () => {
  const test = 'import unittest\nfrom _tools import fixmod\n\nclass T(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(fixmod.VALUE, 2)\n\nif __name__ == "__main__":\n    unittest.main()\n';
  const r = repoWith((cwd) => put(cwd, { '_tools/fixmod.py': 'VALUE = 2\n', '_tools/test_x.py': test }), { '_tools/fixmod.py': 'VALUE = 1\n', 'keep.txt': 'k\n' });
  const before = git(r.cwd, ['status', '--porcelain']);
  const { v, calls } = await prove(r, { testCommand: undefined });
  expect(v).toMatchObject({ status: 'pass' }); expect(calls[0]?.command).toBe(`${platform.shell.python} -m unittest '_tools/test_x.py'`); expect(calls).toHaveLength(2);
  expect(git(r.cwd, ['status', '--porcelain'])).toBe(before); expect(readFileSync(join(r.cwd, '_tools/fixmod.py'), 'utf8')).toBe('VALUE = 2\n');
});
it('tests_prove：只改了测试 → unknown 没证明', async () => {
  const r = repoWith((cwd) => put(cwd, { 'fix.test.js': 't' })); const { v, calls } = await prove(r, { testCommand: 'true' });
  expect(v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没证明') }); expect(calls).toHaveLength(1);
});
it('tests_prove：改动后那遍超时 → unknown 没判成；换回基线那遍超时也是，工作区都复原', async () => {
  const r = repoWith(standardWork()); const before = snapshot(r.cwd);
  const first = await prove(r, { run: async () => ({ result: 'timeout', exitCode: null, outputTail: '' }) });
  expect(first.v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没判成') }); expect(first.calls).toHaveLength(1);
  expect(first.calls.every(c => c.timeoutMs <= 3 * 60 * 1000)).toBe(true); expect(snapshot(r.cwd)).toEqual(before);
  const real = runReal(r.cwd); let n = 0;
  const second = await prove(r, { run: async (command) => n++ === 0 ? real(command) : { result: 'timeout', exitCode: null, outputTail: '' } });
  expect(second.v).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没判成') }); expect(second.calls).toHaveLength(2);
  expect(second.calls[1]?.timeoutMs).toBeLessThanOrEqual(3 * 60 * 1000); expect(snapshot(r.cwd)).toEqual(before);
});

// ——— WorkerRunner 层：假工人、真 git、真跑测试命令 ———
function runnerFixture(o: { testCommand?: string; router?: boolean; runTest?: typeof runSandboxedTest } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-prove-run-')); initDataDir(d); const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); commit(repo, 'base');
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  workers.repo_test_commands = { [repo]: o.testCommand ?? FIX_TEST };
  const config = testConfig(d, 'http://127.0.0.1:1'); if (o.router === false) config.models.router = null;
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = []; let wakes = 0;
  const runTest = o.runTest ?? vi.fn<typeof runSandboxedTest>(async ({ command, cwd }) => runReal(cwd)(command));
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, config, env: { PATH: process.env.PATH, HOME: d, YUAN_TEST_KEY: 'fake' }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => { wakes++; }, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const checked = precheck({ worker: 'fake', repo }, workers); if (!checked.ok) throw new Error(checked.reason);
  const ticket = tickets.dispatch('dispatch:prove', { ...checked, title: '修好它', goal: '把 fix 做出来', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  const latest = () => present(tickets.latest(ticket.id));
  const run = async (work: (cwd: string) => void, lastMessage = '做完了') => {
    await runner.execute(ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect);
    work(present(inputs.at(-1)).cwd); const a = latest(); present(results.at(-1))({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => ['completed', 'stopped'].includes(tickets.assignment(a.id).status)); return a.id;
  };
  const facts = () => JSON.parse(present(ledger.pending().at(-1)).body) as { result: string; verification: { criterion: string; status: string; reason: string }[]; nudged: boolean };
  const judgeEvents = () => ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='judge'").all() as { payload: string }[];
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  return { d, ledger, tickets, ticket, runner, runTest, run, facts, judgeEvents, latest, wakes: () => wakes };
}
const nudges = (f: ReturnType<typeof runnerFixture>) => f.ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='nudge'").get();
const workFixed = (cwd: string) => { put(cwd, { 'fix.txt': 'fixed', 'fix.test.js': 't' }); commit(cwd); };

it('runner：工人加的测试改动前失败、改动后通过 → 做完（done），不需要全量测试', async () => {
  const f = runnerFixture({ router: false }); await f.run(workFixed);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' }); expect(f.facts().verification.map(v => v.status)).toEqual(['pass', 'pass', 'pass']);
  expect(f.runTest).toHaveBeenCalledTimes(2);
});
it('runner：没有加或改测试 → 停在等主人（不返工），结果文字和收件箱卡片都写没证明', async () => {
  const f = runnerFixture({ router: false }); await f.run((cwd) => { put(cwd, { 'fix.txt': 'fixed' }); commit(cwd); });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null }); expect(f.latest().status).toBe('completed'); expect(nudges(f)).toEqual({ n: 0 });
  expect(f.facts().result).toContain('没证明'); expect(f.runTest).not.toHaveBeenCalled();
  const card = present(f.ledger.db.prepare("SELECT body FROM inbox_items WHERE kind='alert'").get() as { body: string }); expect(JSON.parse(card.body).lines.join('')).toContain('没证明');
});
it('runner：测试超时 → 停在等主人，写没判成，不返工', async () => {
  const f = runnerFixture({ router: false, runTest: vi.fn<typeof runSandboxedTest>(async () => ({ result: 'timeout', exitCode: null, outputTail: '' })) }); await f.run(workFixed);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null }); expect(nudges(f)).toEqual({ n: 0 }); expect(f.latest().status).toBe('completed');
  expect(f.facts().result).toContain('没判成'); expect(f.facts().nudged).toBe(false);
});
it('runner：测试在改动后没过 → 照旧返工一次', async () => {
  const f = runnerFixture({ router: false }); await f.run((cwd) => { put(cwd, { 'fix.txt': 'broken', 'fix.test.js': 't' }); commit(cwd); });
  expect(f.latest().status).toBe('queued'); expect(nudges(f)).toEqual({ n: 1 });
});

it('runner：全量里挂的只有改动前就挂的文件 → 做完（done），汇报里提一句没算这单', async () => {
  const out = ' FAIL  old.test.js > x\nError: x\n Test Files  1 failed | 1 passed (2)';
  const f = runnerFixture({ router: false, testCommand: 'vitest run', runTest: vi.fn<typeof runSandboxedTest>(async () => ({ result: 'fail', exitCode: 1, outputTail: out })) });
  const repo = join(f.d, 'repo'); put(repo, { 'old.test.js': 't' }); commit(repo, 'old test');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('[\"tests_pass\"]')) WHERE id=?").run(f.ticket.id);
  await f.run((cwd) => { put(cwd, { 'x.txt': 'x' }); commit(cwd); });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.facts().verification).toEqual([expect.objectContaining({ criterion: 'tests_pass', status: 'pass', reason: expect.stringContaining('改动前就挂，不算这单') })]);
  expect(f.facts().result).toContain('old.test.js 改动前就挂，没算这单');
});

// ——— 交付判官 ———
const notes = [{ item: '导出按钮', why: '目标要按钮，改动里只有命令', disclosed: false }, { item: '英文版', why: '工人说没时间做', disclosed: true }];
it('判官：交活后记一条 judge 事件，结果卡带上；再报同一轮不再问模型', async () => {
  model.complete.mockResolvedValue(JSON.stringify({ notes }));
  const f = runnerFixture(); const id = await f.run(workFixed, '做完了，英文版没做');
  await waitFor(() => f.judgeEvents().length === 1);
  expect(JSON.parse(present(f.judgeEvents()[0]).payload)).toEqual({ notes }); expect(resultCard(f.ledger, f.ticket.id)?.judge).toEqual(notes);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' }); expect(model.complete).toHaveBeenCalledTimes(1);
  const prompt = present(model.complete.mock.calls[0])[0].prompt; expect(prompt).toContain('把 fix 做出来'); expect(prompt).toContain('英文版没做');
  f.runner.report(id, '重报', '做完了，英文版没做', 'final2');
  await new Promise((resolve) => setTimeout(resolve, 100)); expect(model.complete).toHaveBeenCalledTimes(1); expect(f.judgeEvents()).toHaveLength(1);
});
it('判官：停在没证明（等主人）也看一遍；模型报错 → 不记事件、票状态不变', async () => {
  model.complete.mockRejectedValue(new Error('模型挂了'));
  const f = runnerFixture(); await f.run((cwd) => { put(cwd, { 'fix.txt': 'fixed' }); commit(cwd); });
  await waitFor(() => model.complete.mock.calls.length === 1); await new Promise((resolve) => setTimeout(resolve, 100));
  expect(f.judgeEvents()).toEqual([]); expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null }); expect(resultCard(f.ledger, f.ticket.id)?.judge).toEqual([]);
});
it('判官：模型回了坏 JSON → 同样不记事件；没配 router 模型就不问', async () => {
  model.complete.mockResolvedValue('看起来都做了');
  const bad = runnerFixture(); await bad.run(workFixed); await waitFor(() => model.complete.mock.calls.length === 1); await new Promise((resolve) => setTimeout(resolve, 100));
  expect(bad.judgeEvents()).toEqual([]); expect(bad.tickets.get(bad.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  model.complete.mockClear(); const none = runnerFixture({ router: false }); await none.run(workFixed); await new Promise((resolve) => setTimeout(resolve, 100));
  expect(model.complete).not.toHaveBeenCalled(); expect(none.judgeEvents()).toEqual([]);
});
it('readDeliveryNotes：形状不对、多余字段都抛；最多留 3 条', () => {
  const note = (n: number) => ({ item: `东西${n}`, why: '对不上', disclosed: n % 2 === 0 });
  expect(() => readDeliveryNotes('都做完了')).toThrow();
  expect(() => readDeliveryNotes({"notes":[],"ok":true})).toThrow();
  expect(() => readDeliveryNotes({"notes":[{"item":"a","why":"b"}]})).toThrow();
  expect(readDeliveryNotes({"notes":[]})).toEqual([]);
  expect(readDeliveryNotes({ notes: [1, 2, 3, 4, 5].map(note) })).toEqual([1, 2, 3].map(note));
});
