// 核实按这一步实际交的东西定标准：只交文档不要测试；全量里机器忙挂的文件单独复跑；Playwright e2e 用仓库的 e2e 脚本跑。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CompletionCriterion } from '@yuan/shared';
import { failedTestFiles, scopedTestCommand, verifyCompletion } from '../src/workers/completion.ts';
import { runSandboxedTest, type SandboxedTestResult } from '../src/workers/srt.ts';
import { git } from '../src/workers/worktree.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } git(cwd, ['add', '-A']); };
const commit = (cwd: string, message: string) => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '-q', '--allow-empty', '-m', message]);
function repoWith(base: Record<string, string>, work: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-scope-')); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-q', '-b', 'main']); put(cwd, base); commit(cwd, 'base'); const baseline = git(cwd, ['rev-parse', 'HEAD']).trim();
  git(cwd, ['checkout', '-q', '-b', 'yuan/t']); put(cwd, work); commit(cwd, 'work');
  return { cwd, baseline };
}
type Call = { command: string; timeoutMs: number; tailBytes: number | undefined; hadFix: boolean; src: string | null };
async function check(r: { cwd: string; baseline: string }, criteria: CompletionCriterion[], testCommand: string | undefined, answer: (call: Call, n: number) => SandboxedTestResult) {
  const calls: Call[] = [];
  const evidence = await verifyCompletion({ criteria, cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand, signal: new AbortController().signal,
    run: async (command, timeoutMs, tailBytes) => { const call = { command, timeoutMs, tailBytes, hadFix: existsSync(join(r.cwd, 'fix.css')), src: existsSync(join(r.cwd, 'src/a.ts')) ? readFileSync(join(r.cwd, 'src/a.ts'), 'utf8') : null }; calls.push(call); return answer(call, calls.length - 1); } });
  return { evidence, calls, v: Object.fromEntries(evidence.verification.map((x) => [x.criterion, x])) };
}
const pass: SandboxedTestResult = { result: 'pass', exitCode: 0, outputTail: 'ok' };
const fail = (outputTail = 'boom'): SandboxedTestResult => ({ result: 'fail', exitCode: 1, outputTail });

// ——— 1. 只交文档 ———
it('只改了 docs/** 和 *.md：tests_prove、tests_pass 都算过，测试一遍不跑', async () => {
  const r = repoWith({ 'src/a.ts': 'x\n' }, { 'docs/tech/审计.md': '# 审计\n', 'README.md': 'r\n', 'docs/img/flow.svg': '<svg/>' });
  const { v, calls } = await check(r, ['new_commit', 'clean_tree', 'tests_prove', 'tests_pass'], 'pnpm test', () => fail());
  expect(calls).toEqual([]);
  expect(v.tests_prove).toMatchObject({ status: 'pass', reason: expect.stringContaining('只改了文档') });
  expect(v.tests_pass).toMatchObject({ status: 'pass', reason: expect.stringContaining('docs/tech/审计.md') });
});
it('文档里夹了代码改动：照旧要测试证明，没加测试是没证明', async () => {
  const r = repoWith({ 'src/a.ts': 'x\n' }, { 'docs/x.md': 'd\n', 'src/a.ts': 'y\n' });
  const { v, calls } = await check(r, ['tests_prove'], 'pnpm test', () => pass);
  expect(calls).toEqual([]); expect(v.tests_prove).toMatchObject({ status: 'unknown', reason: '没证明：工人没有加或改测试' });
});

// ——— 2. 全量测试里机器忙挂的文件单独复跑 ———
// 真 vitest 4 的失败汇总（截自本机），一个导入就坏的套件、一个断言、一个超时。
const VITEST_FAIL = [
  ' ❯ apps/core/test/m5-faults.test.ts (12 tests | 1 failed) 4ms', '   × 计时 3ms', '',
  '⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  apps/core/test/plan.test.ts [ apps/core/test/plan.test.ts ]', 'Error: 清单已取消', '',
  '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  apps/core/test/m5-faults.test.ts > 计时', 'AssertionError: expected 1200 to be less than 1000', ' ❯ apps/core/test/m5-faults.test.ts:2:28',
  '', '\x1b[31m FAIL \x1b[39m apps/core/test/memory-tools.test.ts > 记一条', 'Error: Test timed out in 30000ms.', '',
  ' Test Files  3 failed | 340 passed (343)', '      Tests  3 failed | 3877 passed (3880)',
].join('\n');
// 按输出里出现的顺序：失败套件的汇总在失败用例前面。
const FLAKY = ['apps/core/test/plan.test.ts', 'apps/core/test/m5-faults.test.ts', 'apps/core/test/memory-tools.test.ts'];
const flakyRepo = () => repoWith({ 'src/a.ts': 'x\n', ...Object.fromEntries(FLAKY.map((f) => [f, 't'])) }, { 'src/a.ts': 'y\n' });

it('failedTestFiles：从 vitest 失败汇总认出挂了的文件；数目对不上或有 Unhandled Error 就认不出', () => {
  const { cwd } = flakyRepo();
  expect(failedTestFiles(cwd, VITEST_FAIL)).toEqual(FLAKY);
  expect(failedTestFiles(cwd, VITEST_FAIL.replace('3 failed | 340', '4 failed | 339'))).toBeNull();
  expect(failedTestFiles(cwd, `${VITEST_FAIL}\n⎯⎯ Unhandled Errors ⎯⎯\nVitest caught 1 unhandled error`)).toBeNull();
  expect(failedTestFiles(cwd, 'FAILED (failures=2)')).toBeNull();
});
it('tests_pass：全量挂了计时、超时类文件，单独复跑都过 → pass，复跑只点名这几个文件', async () => {
  const r = flakyRepo();
  // 元仓库配的测试命令是 npm test（npm 会吞掉 --，vitest 收到的是文件）。
  const { v, calls, evidence } = await check(r, ['tests_pass'], 'npm test', (_, n) => n === 0 ? fail(VITEST_FAIL) : pass);
  expect(calls.map((c) => c.command)).toEqual(['npm test', scopedTestCommand('npm test', FLAKY)]);
  expect(calls[1]?.command).toBe(`npm test -- ${FLAKY.map((f) => `'${f}'`).join(' ')}`);
  expect(calls[0]?.tailBytes).toBeGreaterThanOrEqual(64 * 1024);
  expect(v.tests_pass).toMatchObject({ status: 'pass', reason: expect.stringContaining('单独复跑都过了') });
  expect(evidence.rerun).toEqual({ files: FLAKY, command: calls[1]?.command, result: 'pass' });
});
it('tests_pass：单独复跑还挂 → fail；复跑超时 → unknown 没判成；认不出文件 → 不复跑，照旧 fail', async () => {
  // 改回改动前能过：是这单弄挂的，没过。
  const still = await check(flakyRepo(), ['tests_pass'], 'pnpm test', (_, n) => n === 2 ? pass : fail(VITEST_FAIL));
  expect(still.calls).toHaveLength(3); expect(still.v.tests_pass).toMatchObject({ status: 'fail', reason: expect.stringContaining('单独复跑还挂') });
  expect(still.v.tests_pass?.reason).toContain(FLAKY.join('、')); expect(still.v.tests_pass?.reason).not.toContain('改动前就挂');
  const slow = await check(flakyRepo(), ['tests_pass'], 'pnpm test', (_, n) => n === 0 ? fail(VITEST_FAIL) : { result: 'timeout', exitCode: null, outputTail: '' });
  expect(slow.v.tests_pass).toMatchObject({ status: 'unknown', reason: expect.stringContaining('没判成') });
  const opaque = await check(flakyRepo(), ['tests_pass'], 'pnpm test', () => fail('FAILED (failures=2)'));
  expect(opaque.calls).toHaveLength(1); expect(opaque.v.tests_pass).toMatchObject({ status: 'fail', reason: 'tests_pass: fail' });
});
it('tests_pass：挂的文件改动前就挂 → pass，理由写明；改回改动前再换回，HEAD 和工作区原样', async () => {
  const r = flakyRepo(); const head = git(r.cwd, ['rev-parse', 'HEAD']);
  const { v, calls, evidence } = await check(r, ['tests_pass'], 'npm test', () => fail(VITEST_FAIL));
  expect(calls).toHaveLength(3);
  expect(calls[2]?.command).toBe(calls[1]?.command); expect(calls[2]?.src).toBe('x\n'); expect(calls[1]?.src).toBe('y\n');
  expect(v.tests_pass).toMatchObject({ status: 'pass', reason: expect.stringContaining('改动前就挂，不算这单') });
  expect(evidence.rerun?.base).toMatchObject({ files: FLAKY, result: 'fail', preexisting: FLAKY });
  expect(git(r.cwd, ['status', '--porcelain'])).toBe(''); expect(git(r.cwd, ['rev-parse', 'HEAD'])).toBe(head);
  expect(readFileSync(join(r.cwd, 'src/a.ts'), 'utf8')).toBe('y\n');
});
it('tests_pass：只有一部分改动前就挂 → fail，只点名剩下的；这单新加的挂了文件不可能是旧的', async () => {
  const onlyPlan = ' FAIL  apps/core/test/plan.test.ts > x\nError: x\n Test Files  1 failed | 2 passed (3)';
  const part = await check(flakyRepo(), ['tests_pass'], 'pnpm test', (_, n) => n === 2 ? fail(onlyPlan) : fail(VITEST_FAIL));
  expect(part.v.tests_pass).toMatchObject({ status: 'fail', reason: expect.stringContaining('apps/core/test/m5-faults.test.ts、apps/core/test/memory-tools.test.ts 单独复跑还挂') });
  expect(part.v.tests_pass?.reason).toContain('apps/core/test/plan.test.ts 改动前就挂，不算这单');
  expect(part.evidence.rerun?.base?.preexisting).toEqual(['apps/core/test/plan.test.ts']);

  const added = 'apps/core/test/new.test.ts';
  const r = repoWith({ 'src/a.ts': 'x\n' }, { 'src/a.ts': 'y\n', [added]: 't' });
  const out = ` FAIL  ${added} > x\nError: x\n Test Files  1 failed | 2 passed (3)`;
  const mine = await check(r, ['tests_pass'], 'pnpm test', () => fail(out));
  expect(mine.calls).toHaveLength(2); // 新文件改动前不存在，不用再跑一遍
  expect(mine.v.tests_pass).toMatchObject({ status: 'fail', reason: expect.stringContaining(`${added} 单独复跑还挂`) });
  expect(mine.evidence.rerun?.base).toBeUndefined();
});

// ——— 3. Playwright e2e ———
// 工人改了样式、写了 e2e：fix.css 在（改动后）就过，换回改动前就不过。
const E2E_BASE = { 'playwright.config.ts': "export default defineConfig({ testDir: './apps/web/e2e', timeout: 90_000 });\n", 'package.json': '{"scripts":{"test":"vitest run","e2e":"pnpm build && playwright test"}}\n', 'apps/web/src/a.css': 'a{}\n' };
const byFix = (call: Call) => call.hadFix ? pass : fail();
it('tests_prove：改过的 Playwright spec 用仓库的 e2e 脚本跑（pnpm 不加 --），改动前失败、改动后通过 → pass', async () => {
  const r = repoWith(E2E_BASE, { 'fix.css': 'img{}\n', 'apps/web/e2e/images.spec.ts': 't' });
  const { v, calls } = await check(r, ['tests_prove'], 'pnpm test', byFix);
  expect(calls.map((c) => c.command)).toEqual(["pnpm run e2e 'apps/web/e2e/images.spec.ts'", "pnpm run e2e 'apps/web/e2e/images.spec.ts'"]);
  expect(calls.map((c) => c.hadFix)).toEqual([true, false]);
  expect(calls[0]?.timeoutMs).toBe(6 * 60 * 1000);
  expect(v.tests_prove).toMatchObject({ status: 'pass' });
});
it('tests_prove：单测和 e2e 一起改 → 两条接起来跑；npm 仓库用 npm run e2e --', async () => {
  const r = repoWith(E2E_BASE, { 'fix.css': 'img{}\n', 'apps/web/e2e/images.spec.ts': 't', 'apps/web/test/css.test.ts': 't' });
  const { v, calls } = await check(r, ['tests_prove'], 'npm test', byFix);
  expect(calls[0]?.command).toBe("npm test -- 'apps/web/test/css.test.ts' && npm run e2e -- 'apps/web/e2e/images.spec.ts'");
  expect(v.tests_prove).toMatchObject({ status: 'pass' });
});
it('tests_prove：有 e2e 却没有 e2e 脚本 → unknown，原因写明是 Playwright e2e，一遍不跑', async () => {
  const r = repoWith({ ...E2E_BASE, 'package.json': '{"scripts":{"test":"vitest run"}}\n' }, { 'fix.css': 'img{}\n', 'apps/web/e2e/images.spec.ts': 't' });
  const { v, calls } = await check(r, ['tests_prove'], 'pnpm test', byFix);
  expect(calls).toEqual([]); expect(v.tests_prove).toMatchObject({ status: 'unknown', reason: expect.stringContaining('Playwright e2e') });
});
it('runSandboxedTest：给了 tailBytes 就多留输出，不给照旧留 8K', async () => {
  const command = "node -e \"process.stdout.write('x'.repeat(20000))\"";
  const input = { command, cwd: tmpdir(), env: { PATH: process.env.PATH ?? '' }, ticketId: 'tkt-scope', dataDir: tmpdir() };
  expect((await runSandboxedTest(input)).outputTail).toHaveLength(8192);
  expect((await runSandboxedTest({ ...input, tailBytes: 64 * 1024 })).outputTail).toHaveLength(20000);
});
