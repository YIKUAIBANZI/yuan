// 核实按改动分级（TECH B11）：按仓库规则表判 L0–L4、写出判级理由；小改动只跑受影响测试，核心路径补全量，高风险过了也停下等 review。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CompletionCriterion, Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { initDataDir } from '../src/init.ts';
import { precheck } from '../src/policy/precheck.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { levelChecks, verifyCompletion, type CompletionEvidence } from '../src/workers/completion.ts';
import { classify, globRegExp, levelFloors, parseLevelConfig, type LevelConfig } from '../src/workers/verify-level.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest, SandboxedTestResult } from '../src/workers/srt.ts';
import { git } from '../src/workers/worktree.ts';
import { resultCard } from '../src/ui/result-card.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); });
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } git(cwd, ['add', '-A']); };
const commit = (cwd: string, message = 'work') => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '-q', '--allow-empty', '-m', message]);

// 元仓库自己的规则表：判级规则改了，这些例子要跟着看一眼。
const YUAN = parseLevelConfig(readFileSync(join(import.meta.dirname, '../../../verify-levels.yaml'), 'utf8'));
const ch = (path: string, added = 10, deleted = 0) => ({ path, added, deleted });

it('globRegExp：* 不跨目录，** 跨目录也能是零层', () => {
  expect(globRegExp('apps/core/src/**').test('apps/core/src/workers/runner.ts')).toBe(true);
  expect(globRegExp('apps/web/*.html').test('apps/web/navigation.html')).toBe(true);
  expect(globRegExp('apps/web/*.html').test('apps/web/src/a.html')).toBe(false);
  expect(globRegExp('**/*.md').test('README.md')).toBe(true);
  expect(globRegExp('apps/*/test/**').test('apps/web/test/a.test.ts')).toBe(true);
});

it('元的规则表：只改了 core 一个工具文件和它的测试 → L1，理由写清改了哪、跑受影响测试 + typecheck + lint，不跑全量', () => {
  const lv = classify([ch('apps/core/src/agent/tools/memory.ts', 20, 4), ch('apps/core/test/memory-tools.test.ts', 30)], YUAN);
  expect(lv).toMatchObject({ level: 1, full: false, review: false, e2e: [], source: 'repo', affected: 'pnpm vitest related --run --passWithNoTests', typecheck: 'pnpm typecheck', lint: 'pnpm lint', sources: ['apps/core/src/agent/tools/memory.ts'] });
  expect(lv.summary).toBe('判 L1（小改动），因为只改了 apps/core/src/agent/tools 下 1 个代码文件（24 行），另有 1 个测试或文档；core 其余代码：apps/core/src/agent/tools/memory.ts');
});

it('元的规则表：碰了 workers/核实核心 → L2 跑全量；迁移 → L4 全量且要 review；界面 → L3 带冒烟 spec', () => {
  expect(classify([ch('apps/core/src/workers/runner.ts')], YUAN)).toMatchObject({ level: 2, full: true, review: false, summary: '判 L2（中改动），因为工人、核实与调度核心：apps/core/src/workers/runner.ts' });
  expect(classify([ch('apps/core/migrations/0060_x.sql'), ch('apps/core/src/agent/x.ts')], YUAN)).toMatchObject({ level: 4, full: true, review: true, summary: '判 L4（高风险），因为数据库迁移：apps/core/migrations/0060_x.sql' });
  const ui = classify([ch('apps/web/src/components/Board.tsx'), ch('apps/web/src/components/Row.tsx')], YUAN);
  expect(ui).toMatchObject({ level: 3, full: false, e2e: ['apps/web/e2e/board.spec.ts', 'apps/web/e2e/chat-send.spec.ts'], summary: expect.stringContaining('判 L3（界面改动），因为界面：apps/web/src/components/Board.tsx、apps/web/src/components/Row.tsx') });
  // 界面加核心路径：级别取高的那个号，全量和 e2e 都跑。
  expect(classify([ch('apps/web/src/a.tsx'), ch('apps/core/src/ledger/tickets.ts')], YUAN)).toMatchObject({ level: 3, full: true, e2e: expect.arrayContaining(['apps/web/e2e/board.spec.ts']) });
  // 工人改了的 e2e spec 本身也跑。
  expect(classify([ch('apps/web/e2e/settings.spec.ts')], YUAN).e2e).toContain('apps/web/e2e/settings.spec.ts');
});

it('元的规则表：没被规则覆盖的文件按高一级 L2；改动多、跨模块、叠了别的单也到 L2；只改文档 L0 什么都不跑', () => {
  expect(classify([ch('apps/mac/Sources/Hotkey.swift')], YUAN)).toMatchObject({ level: 2, full: true, summary: '判 L2（中改动），因为apps/mac/Sources/Hotkey.swift 没有规则覆盖，按高一级 L2' });
  const many = classify(Array.from({ length: 9 }, (_, i) => ch(`apps/core/src/agent/f${i}.ts`)), YUAN);
  expect(many).toMatchObject({ level: 2, full: true, summary: expect.stringContaining('改了 9 个代码文件、90 行，超过小改动上限（8 个、400 行）') });
  expect(classify([ch('apps/core/src/agent/x.ts', 401)], YUAN).level).toBe(2);
  // 测试和文档写得再多也不算大改动。
  expect(classify([ch('apps/core/src/agent/x.ts'), ...Array.from({ length: 20 }, (_, i) => ch(`apps/core/test/t${i}.test.ts`, 100))], YUAN).level).toBe(1);
  expect(classify([ch('apps/core/src/agent/x.ts'), ch('apps/web/test/y.test.ts'), ch('apps/core/src/chat/run.ts')], YUAN).level).toBe(1);
  expect(classify([ch('apps/core/src/agent/x.ts'), ch('apps/mac/a.swift')], YUAN).reasons).toContain('L2 跨模块：apps/core、apps/mac');
  expect(classify([ch('apps/core/src/agent/x.ts')], YUAN, [], 2)).toMatchObject({ level: 2, full: true, summary: '判 L2（中改动），因为叠了别的单（2 个合并提交），整合一律跑全量' });
  expect(classify([ch('docs/tech/B11-结果核验.md'), ch('handoff.md')], YUAN)).toMatchObject({ level: 0, full: false, e2e: [], summary: '判 L0（只交文档），因为只改了文档：docs/tech/B11-结果核验.md、handoff.md' });
  expect(classify([ch('docs/a.md')], YUAN).affected).toBeUndefined();
});

it('派工只能往上抬：指定 L4 的文档改动也要全套和 review；指定 L1 压不低核心路径的 L2；点名全量至少 L2', () => {
  const floors = (m: object) => levelFloors(JSON.stringify(m));
  expect(floors({ verify_level: 4, completion: ['new_commit'] })).toEqual([{ level: 4, why: '派工指定 L4' }]);
  expect(floors({ completion: ['tests_pass'] })).toEqual([{ level: 2, why: '派工点名了全量测试' }]);
  expect(classify([ch('docs/a.md')], YUAN, floors({ verify_level: 4 }))).toMatchObject({ level: 4, full: true, review: true, summary: '判 L4（高风险），因为派工指定 L4' });
  expect(classify([ch('apps/core/src/workers/runner.ts')], YUAN, floors({ verify_level: 1 }))).toMatchObject({ level: 2, full: true });
  expect(classify([ch('apps/core/src/agent/x.ts')], YUAN, floors({ verify_level: 3 }))).toMatchObject({ level: 3, e2e: ['apps/web/e2e/board.spec.ts', 'apps/web/e2e/chat-send.spec.ts'] });
});

it('元的规则表：路径看着是小改动、改动行碰了凭据（钥匙串、cookie、OAuth）→ L4；只在测试里提到不算', () => {
  // 重放里的两张：浏览器改成读系统钥匙串和 Chrome 的 cookie；Google 连接器改 OAuth 换令牌走的 fetch。
  const browser = classify([{ ...ch('apps/core/src/agent/mcp-oauth-free.ts', 21, 4), text: "+const launchOptions = { ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'] };" }], YUAN);
  expect(browser).toMatchObject({ level: 4, review: true, full: true, summary: '判 L4（高风险），因为凭据相关：apps/core/src/agent/mcp-oauth-free.ts 的改动行提到「keychain」' });
  expect(classify([{ ...ch('apps/core/src/agent/mcp-stateless.ts'), text: '+    // OAuth 发现、换令牌也走此 fetch' }], YUAN).level).toBe(4);
  expect(classify([ch('apps/core/src/agent/mcp-browser.ts')], YUAN).level).toBe(4);
  expect(classify([{ ...ch('apps/core/test/mcp.test.ts'), text: '+oauth' }, { ...ch('apps/core/src/agent/x.ts'), text: '+const n = 1;' }], YUAN).level).toBe(1);
});

it('仓库没有规则表：没开分级，只认文档；代码照原标准 L1，不补跑全量也不加命令', () => {
  expect(classify([ch('src/a.ts')], null)).toMatchObject({ level: 1, full: false, source: 'builtin', summary: expect.stringContaining('仓库没有分级规则表 verify-levels.yaml') });
  expect(classify([ch('src/a.ts')], null).affected).toBeUndefined();
  expect(classify([ch('docs/x.md')], null).level).toBe(0);
});

// ——— verifyCompletion：规则表在临时仓库的基线上 ———
const TABLE: LevelConfig = { small_files: 8, small_lines: 400, modules: [], commands: { affected: 'vitest related --run --passWithNoTests', typecheck: 'tsc', lint: 'eslint .' }, content: [{ level: 4, why: '凭据相关', pattern: 'keychain|oauth' }], rules: [
  { level: 4, why: '数据库迁移', paths: ['migrations/**'] }, { level: 2, why: '核心', paths: ['core/**'] }, { level: 1, why: '代码', paths: ['src/**', 'test/**'] }, { level: 0, why: '文档', paths: ['docs/**'] },
] };
const yaml = (t: LevelConfig) => JSON.stringify(t); // JSON 也是合法的 YAML
function repoWith(base: Record<string, string>, work: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-level-')); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-q', '-b', 'main']); put(cwd, base); commit(cwd, 'base'); const baseline = git(cwd, ['rev-parse', 'HEAD']);
  git(cwd, ['checkout', '-q', '-b', 'yuan/t']); put(cwd, work); commit(cwd);
  return { cwd, baseline };
}
const pass = (outputTail = 'ok'): SandboxedTestResult => ({ result: 'pass', exitCode: 0, outputTail });
const fail = (outputTail = 'boom'): SandboxedTestResult => ({ result: 'fail', exitCode: 1, outputTail });
// 工人的测试：fix.txt 里有 fixed 才过，改回基线就挂。
const proveAnswer = (cwd: string) => (command: string): SandboxedTestResult => command.startsWith('npm test') ? (readFileSync(join(cwd, 'src/fix.ts'), 'utf8').includes('fixed') ? pass() : fail()) : pass();
async function check(r: { cwd: string; baseline: string }, o: { criteria?: CompletionCriterion[]; floors?: { level: 0 | 1 | 2 | 3 | 4; why: string }[]; answer?: (command: string) => SandboxedTestResult } = {}) {
  const calls: string[] = []; const answer = o.answer ?? proveAnswer(r.cwd);
  const evidence = await verifyCompletion({ criteria: o.criteria ?? ['new_commit', 'clean_tree', 'tests_prove'], cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand: 'npm test', signal: new AbortController().signal, ...(o.floors && { floors: o.floors }),
    run: async (command) => { calls.push(command); return answer(command); } });
  return { evidence, calls, v: Object.fromEntries(evidence.verification.map((x) => [x.criterion, x])) };
}
const base = { 'verify-levels.yaml': yaml(TABLE), 'src/fix.ts': 'old\n', 'core/run.ts': 'x\n' };
const fixed = { 'src/fix.ts': 'fixed\n', 'test/fix.test.ts': 't\n' };

it('L1：证明改动 + 受影响测试，不跑全量；级别和理由写进证据', async () => {
  const r = repoWith(base, fixed);
  const { evidence, calls, v } = await check(r);
  expect(calls).toEqual(["npm test -- 'test/fix.test.ts'", "npm test -- 'test/fix.test.ts'", "vitest related --run --passWithNoTests 'src/fix.ts'"]);
  expect(v.tests_prove).toMatchObject({ status: 'pass', reason: '改动前失败、改动后通过：1 个测试文件；受影响测试都过' });
  expect(evidence.criteria).toEqual(['new_commit', 'clean_tree', 'tests_prove']);
  expect(evidence.level).toMatchObject({ level: 1, full: false, summary: expect.stringContaining('判 L1（小改动），因为只改了 src 下 1 个代码文件') });
  expect(evidence.affected).toMatchObject({ sources: ['src/fix.ts'], result: 'pass' });
});

it('L2：碰了核心路径，没点名也补跑全量，tests_pass 进证据', async () => {
  const r = repoWith(base, { ...fixed, 'core/run.ts': 'y\n' });
  const { evidence, calls, v } = await check(r);
  // 全量包含受影响测试，不重复跑 vitest related。
  expect(calls).toEqual(["npm test -- 'test/fix.test.ts'", "npm test -- 'test/fix.test.ts'", 'npm test']); expect(v.tests_pass).toMatchObject({ status: 'pass' });
  expect(evidence.criteria).toEqual(['new_commit', 'clean_tree', 'tests_prove', 'tests_pass']);
  expect(evidence.level).toMatchObject({ level: 2, summary: '判 L2（中改动），因为核心：core/run.ts' });
});

it('工人改规则表想把自己判轻：本单仍按基线上的表判，改表本身算没覆盖', async () => {
  const lowered: LevelConfig = { ...TABLE, rules: [{ level: 1, why: '全都算小', paths: ['**'] }] };
  const r = repoWith(base, { ...fixed, 'core/run.ts': 'y\n', 'verify-levels.yaml': yaml(lowered) });
  const { evidence, calls } = await check(r);
  expect(evidence.level?.level).toBeGreaterThanOrEqual(2); expect(evidence.level?.reasons).toEqual(expect.arrayContaining(['L2 verify-levels.yaml 没有规则覆盖，按高一级 L2', 'L2 核心：core/run.ts']));
  expect(calls).toContain('npm test');
});

it('受影响测试一个都没有：改动没人测，按高一级补跑全量；挂了的文件单独复跑过就算过', async () => {
  const none = repoWith(base, fixed);
  const a = await check(none, { answer: (c) => c.startsWith('vitest related') ? pass('No test files found, exiting with code 0') : proveAnswer(none.cwd)(c) });
  expect(a.calls.at(-1)).toBe('npm test'); expect(a.v.tests_pass).toMatchObject({ status: 'pass' });
  expect(a.evidence.level).toMatchObject({ level: 2, full: true, summary: expect.stringContaining('没有一个测试引用到（vitest related 找不到），没有单测管着，按高一级补跑全量（按规则表原判 L1）') });

  const flaky = repoWith({ ...base, 'test/other.test.ts': 't\n' }, fixed);
  const out = ' FAIL  test/other.test.ts > 计时\nError: Test timed out in 30000ms.\n Test Files  1 failed | 1 passed (2)';
  const b = await check(flaky, { answer: (c) => c.startsWith('vitest related') ? fail(out) : proveAnswer(flaky.cwd)(c) });
  expect(b.calls.at(-1)).toBe("npm test -- 'test/other.test.ts'");
  expect(b.v.tests_prove).toMatchObject({ status: 'pass', reason: expect.stringContaining('受影响测试首跑挂了 test/other.test.ts，单独复跑都过了') });
  // 改回改动前能过，说明是这单弄挂的。
  const atHead = () => readFileSync(join(flaky.cwd, 'src/fix.ts'), 'utf8').includes('fixed');
  const c = await check(flaky, { answer: (cmd) => cmd.startsWith('vitest related') || cmd === "npm test -- 'test/other.test.ts'" ? (atHead() ? fail(out) : pass()) : proveAnswer(flaky.cwd)(cmd) });
  expect(c.v.tests_prove).toMatchObject({ status: 'fail', reason: '受影响测试没过：test/other.test.ts 单独复跑还挂' });
  // 改动前就挂的，不算这单。
  const d = await check(flaky, { answer: (cmd) => cmd.startsWith('vitest related') || cmd === "npm test -- 'test/other.test.ts'" ? fail(out) : proveAnswer(flaky.cwd)(cmd) });
  expect(d.v.tests_prove).toMatchObject({ status: 'pass', reason: expect.stringContaining('test/other.test.ts 改动前就挂，不算这单') });
  expect(d.evidence.affected?.rerun?.base).toMatchObject({ preexisting: ['test/other.test.ts'] });
});

it('按内容判：基线规则表里的凭据正则命中代码改动行 → L4，补跑全量；测试文件里提到不算', async () => {
  const r = repoWith(base, { 'src/fix.ts': 'fixed\n// 读系统 keychain\n', 'test/fix.test.ts': 't keychain\n' });
  const { evidence, calls } = await check(r);
  expect(evidence.level).toMatchObject({ level: 4, review: true, summary: '判 L4（高风险），因为凭据相关：src/fix.ts 的改动行提到「keychain」' });
  expect(calls.at(-1)).toBe('npm test');
  const quiet = repoWith(base, { 'src/fix.ts': 'fixed\n', 'test/fix.test.ts': 't keychain\n' });
  expect((await check(quiet)).evidence.level?.level).toBe(1);
});

it('规则表写坏了不当没有：按 L2 跑全量，理由写明读不出', async () => {
  const r = repoWith({ ...base, 'verify-levels.yaml': 'rules: [' }, fixed);
  const { evidence, calls } = await check(r);
  expect(evidence.level?.level).toBe(2); expect(evidence.level?.summary).toContain('规则表 verify-levels.yaml 读不出'); expect(calls.at(-1)).toBe('npm test');
});

it('levelChecks：补上 typecheck、lint 和补跑的全量；acceptance 里已有的同一条命令不重复；L0 不加', () => {
  const ev = (level: 0 | 1 | 2, criteria: CompletionCriterion[]): CompletionEvidence => ({ criteria, verification: criteria.map((criterion) => ({ criterion, status: 'pass', reason: '' })), test_output_tail: '', test_files_changed: [], git_status: '',
    level: { ...classify([ch(level === 0 ? 'docs/a.md' : level === 2 ? 'core/a.ts' : 'src/a.ts')], TABLE) } });
  const given = [{ kind: 'criterion' as const, name: 'tests_prove' as const }, { kind: 'command' as const, cmd: 'tsc' }];
  expect(levelChecks(ev(1, ['tests_prove']), given, '/nowhere', 'npm test')).toEqual([...given, { kind: 'command', cmd: 'eslint .' }]);
  expect(levelChecks(ev(2, ['tests_prove', 'tests_pass']), given, '/nowhere', 'npm test')).toEqual([...given, { kind: 'criterion', name: 'tests_pass' }, { kind: 'command', cmd: 'eslint .' }]);
  expect(levelChecks(ev(0, ['tests_prove']), given, '/nowhere', 'npm test')).toEqual(given);
});

it('levelChecks：界面改动跑 e2e 冒烟，带 trace 截屏、输出落在票的临时目录；没有 e2e 脚本就在理由里写没跑', () => {
  const ui: LevelConfig = { ...TABLE, rules: [{ level: 3, why: '界面', paths: ['web/**'], e2e: ['e2e/smoke.spec.ts'] }] };
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-level-e2e-')); cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
  const evidence = (): CompletionEvidence => ({ criteria: ['tests_prove'], verification: [], test_output_tail: '', test_files_changed: [], git_status: '', level: classify([ch('web/a.tsx')], ui) });
  const none = evidence(); expect(levelChecks(none, [], cwd, 'pnpm test')).toEqual([{ kind: 'command', cmd: 'tsc' }, { kind: 'command', cmd: 'eslint .' }]);
  expect(none.level?.reasons.at(-1)).toBe('L3 要跑 e2e 冒烟（e2e/smoke.spec.ts），但仓库 package.json 没有 e2e 脚本，没跑');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { e2e: 'playwright test' } }));
  expect(levelChecks(evidence(), [], cwd, 'pnpm test')).toContainEqual({ kind: 'command', cmd: `pnpm run e2e --trace on --output "$TMPDIR/yuan-e2e" 'e2e/smoke.spec.ts'` });
});

// ——— WorkerRunner：真 git、假工人、假测试沙盒 ———
const RUN_TABLE: LevelConfig = { small_files: 8, small_lines: 400, modules: [], commands: { affected: 'echo related', typecheck: 'echo typecheck', lint: 'echo lint' }, content: [], rules: [
  { level: 4, why: '数据库迁移', paths: ['migrations/**'] }, { level: 1, why: '代码', paths: ['**'] },
] };
function runnerFixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-level-run-')); initDataDir(d); const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init', '-q']);
  put(repo, { 'verify-levels.yaml': yaml(RUN_TABLE), 'fix.txt': 'old' }); commit(repo, 'base');
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  workers.repo_test_commands = { [repo]: 'npm test' };
  const config = testConfig(d, 'http://127.0.0.1:1'); config.models.router = null;
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async ({ command, cwd }) => command.startsWith('npm test') ? (readFileSync(join(cwd, 'fix.txt'), 'utf8') === 'fixed' ? pass() : fail()) : pass());
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, config, env: { PATH: process.env.PATH, HOME: d }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const checked = precheck({ worker: 'fake', repo }, workers); if (!checked.ok) throw new Error(checked.reason);
  const ticket = tickets.dispatch('dispatch:level', { ...checked, title: '修好它', goal: '把 fix 做出来', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  const run = async (work: (cwd: string) => void) => {
    await runner.execute(ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect);
    work(present(inputs.at(-1)).cwd); const a = present(tickets.latest(ticket.id)); present(results.at(-1))({ stopReason: 'end_turn', lastMessage: '做完了' });
    await waitFor(() => ['completed', 'stopped'].includes(tickets.assignment(a.id).status));
  };
  const facts = () => JSON.parse(present(ledger.pending().at(-1)).body) as { result: string };
  cleanup.push(async () => { await runner.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  return { ledger, tickets, ticket, runTest, run, facts };
}
const commands = (f: ReturnType<typeof runnerFixture>) => f.runTest.mock.calls.map(([input]) => input.command);

it('runner：L1 小改动核实全过 → 做完，只跑了证明、受影响测试、typecheck、lint，没跑全量；结果卡标出级别', async () => {
  const f = runnerFixture(); await f.run((cwd) => { put(cwd, { 'fix.txt': 'fixed', 'fix.test.js': 't' }); commit(cwd); });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(commands(f)).toEqual(["npm test -- 'fix.test.js'", "npm test -- 'fix.test.js'", "echo related 'fix.txt'", 'echo typecheck', 'echo lint']);
  const row = present(resultCard(f.ledger, f.ticket.id)).did.find((r) => r.id === 'verify');
  expect(row?.text).toBe('验收全过（5 条，L1 小改动）'); expect(row?.evidence.split('\n')[0]).toContain('判 L1（小改动），因为只改了');
});

it('runner：L4 迁移核实全过也不收，停在等元 review，卡上写判级理由；跑了全量', async () => {
  const f = runnerFixture(); await f.run((cwd) => { put(cwd, { 'fix.txt': 'fixed', 'fix.test.js': 't', 'migrations/0001_x.sql': 'select 1;' }); commit(cwd); });
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(commands(f)).toContain('npm test');
  expect(f.facts().result).toContain('高风险改动，核实全过，等元 review：判 L4（高风险），因为数据库迁移：migrations/0001_x.sql');
  const card = present(f.ledger.db.prepare("SELECT body FROM inbox_items WHERE kind='alert'").get() as { body: string });
  expect((JSON.parse(card.body) as { lines: string[] }).lines.join('')).toContain('等元 review');
  expect(present(resultCard(f.ledger, f.ticket.id)).did.find((r) => r.id === 'verify')?.text).toBe('验收全过（6 条，L4 高风险）');
});
