import { COMPLETION_CRITERIA, type CompletionCriterion } from '@yuan/shared';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { platform } from '../platform/index.ts';
import { slashed } from '../platform/paths.ts';
import { git, noteSwap, undoSwap } from './worktree.ts';
import { refsDrift, snapshotRefs, type RefChange, type RefsSnapshot } from './refs-snapshot.ts';
import type { SandboxedTestResult } from './srt.ts';
import { classify, levelChanges, raiseLevel, verifyLevel, type Floor, type VerifyLevel } from './verify-level.ts';
import type { AcceptanceCheck } from '../verify/index.ts';
// unknown：没证明或没判成，交 Banz，不退回工人。
export type Verification = { criterion: CompletionCriterion; status: 'pass' | 'fail' | 'skipped' | 'unknown'; reason: string };
export type ProveRun = { result: SandboxedTestResult['result']; tail: string };
/** tests_prove 跑了什么：工人的测试文件、实际命令，改动后（head）和改回改动前（base）各一次的结果。 */
export type ProveEvidence = { files: string[]; command: string; head?: ProveRun; base?: ProveRun };
/** tests_pass 首跑挂了的文件单独复跑一次：跑了哪些、命令、结果。 */
export type RerunEvidence = { files: string[]; command: string; result: SandboxedTestResult['result']; base?: BaseEvidence };
/** 复跑还挂的文件换回改动前再跑一遍：跑了哪些、命令、结果，哪些改动前就挂。 */
export type BaseEvidence = { files: string[]; command: string; result: SandboxedTestResult['result']; preexisting: string[] };
/** 受影响测试（vitest related）跑了哪些源文件、命令、结果；挂了的文件单独复跑过就带 rerun。 */
export type AffectedEvidence = { sources: string[]; command: string; result: SandboxedTestResult['result']; tail: string; rerun?: RerunEvidence };
export type CompletionEvidence = { criteria: CompletionCriterion[]; verification: Verification[]; test_output_tail: string; test_files_changed: string[]; git_status: string; test_result?: SandboxedTestResult['result']; prove?: ProveEvidence; rerun?: RerunEvidence; level?: VerifyLevel; affected?: AffectedEvidence };
/** by 是 worker：这一单的工人动的；没有：查不出是谁。 */
export type Drift = (RefChange & { by?: 'worker' })[];
export type DeniedAction = { tool: string; action: string; reason: string };
// 工人只看到 User refused，nudge 要告诉它哪个动作、为什么被拒。内容是工人产生的，只进数据块。
export function deniedForNudge(rows: { detail: string }[]): DeniedAction[] {
  return rows.slice(-20).map(({ detail }) => {
    try {
      // 外部工具的卡没有 request：工具名在 tool，参数在 text。
      const { request, reason, tool, text } = JSON.parse(detail) as { request?: { toolCall?: { name?: unknown; rawInput?: { command?: unknown; file_path?: unknown } } }; reason?: unknown; tool?: unknown; text?: unknown };
      const input = request?.toolCall?.rawInput; const target = input?.command ?? input?.file_path ?? text;
      return { tool: typeof request?.toolCall?.name === 'string' ? request.toolCall.name : typeof tool === 'string' ? tool : '未知', action: typeof target === 'string' ? target.slice(0,500) : '无法解析被拒请求', reason: typeof reason === 'string' ? reason : '未知' };
    } catch { return { tool: '未知', action: '无法解析被拒请求', reason: '未知' }; }
  });
}
// Node 把整条命令放在报错的首行，git 自己说的原因在后面的 fatal: 那行。
const gitReason = (error: unknown): string => error instanceof Error ? /^(?:fatal|error): .*$/m.exec(error.message)?.[0] ?? error.message.split('\n')[0] ?? '' : String(error);
export function criteriaOf(mandate: string): CompletionCriterion[] { return (JSON.parse(mandate) as { completion?: CompletionCriterion[] }).completion ?? ['new_commit','clean_tree']; }
// 解析用 -z 保路径原样；证据给人和工人看，换成换行。
const readableStatus = (status: string): string => status.split('\0').filter(Boolean).join('\n');
export function reconcileRefs(saved: string | undefined, repo: string, branch: string | null, cwd: string | null, failed: (error: unknown) => void = () => {}): Drift {
  try {
    if (!saved || !branch || !cwd) throw new Error('refs_snapshot 缺失');
    const before = JSON.parse(saved) as RefsSnapshot;
    for (const key of ['refs','worktrees'] as const) {
      if (!before[key] || typeof before[key] !== 'object' || Array.isArray(before[key]) || Object.values(before[key]).some((v) => typeof v !== 'string')) throw new Error('refs_snapshot 无效');
    }
    return refsDrift(before,snapshotRefs(repo),branch,cwd);
  } catch (error) { failed(error); return [{ name: 'refs_snapshot 读取或 git 对账失败', before: saved ?? null, after: null }]; }
}
function ignored(path: string, patterns: string[]): boolean {
  return patterns.some((p) => p.endsWith('/') ? path.split('/').slice(0,-1).includes(p.slice(0,-1)) : basename(path) === p);
}
const TEST_DIR = /(^|\/)(__tests__|tests?|specs?)(\/|$)/i;
const TEST_NAME = /(^|\/)(test_[^/]+|[^/]+[._-](test|spec)\.[^/]+|[^/]+_test\.[^/]+)$/i;
const isTest = (p: string): boolean => TEST_DIR.test(p) || TEST_NAME.test(p);
export function testFiles(cwd: string, baseline: string): string[] {
  return git(cwd,['diff','--no-ext-diff','--no-textconv','--ignore-submodules=all','--no-renames','--name-only','-z',`${baseline}..HEAD`,'--'],Number.MAX_SAFE_INTEGER,false).split('\0').filter((p) => p && isTest(p));
}
// 基线到 HEAD 每个改动的路径和状态（A/M/D/T），重命名拆成删旧加新。
function changes(cwd: string, baseline: string): { status: string; path: string }[] {
  const parts = git(cwd,['diff','--no-ext-diff','--no-textconv','--ignore-submodules=all','--no-renames','--name-status','-z',`${baseline}..HEAD`,'--'],Number.MAX_SAFE_INTEGER,false).split('\0');
  const out: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) { const status = parts[i]; const path = parts[i + 1]; if (status && path) out.push({ status: status.slice(0,1), path }); }
  return out;
}
const quote = (s: string): string => `'${s.replaceAll("'","'\\''")}'`;
// 只有 npm 要 -- 且会吞掉它；pnpm/yarn 原样传参，加 -- 会让 Vitest 忽略文件过滤。unittest discover 不收文件，换成直接跑这些文件。
export function scopedTestCommand(command: string, files: string[]): string {
  const list = files.map(quote).join(' ');
  const unittest = /^(\S*python3?)\s+-m\s+unittest\s+discover\b/.exec(command.trim());
  if (unittest) return `${unittest[1]} -m unittest ${list}`;
  return /^npm(\s+-\S+)*\s+(test|t|run|run-script)(\s|$)/.test(command.trim()) ? `${command} -- ${list}` : `${command} ${list}`;
}
// Playwright 的 spec 不归仓库测试命令（vitest 只收 test/**）管：仓库根的 playwright 配置写明了 testDir，就按目录认出来。
function e2eDir(cwd: string): string | null {
  const config = ['playwright.config.ts','playwright.config.mts','playwright.config.js','playwright.config.mjs'].map((f) => join(cwd,f)).find((f) => existsSync(f));
  const dir = config && /testDir\s*:\s*['"`]([^'"`]+)['"`]/.exec(readFileSync(config,'utf8'))?.[1];
  const norm = dir ? slashed(normalize(dir)).replace(/\/+$/,'') : '';
  return norm && norm !== '.' && !norm.startsWith('..') && !isAbsolute(norm) ? norm : null;
}
const hasE2eScript = (cwd: string): boolean => existsSync(join(cwd,'package.json')) && typeof (JSON.parse(readFileSync(join(cwd,'package.json'),'utf8')) as { scripts?: Record<string,unknown> }).scripts?.e2e === 'string';
// playwright 把 -- 之后的都当位置参数、忽略文件过滤去跑整套；pnpm、yarn 原样往后传参数，只有 npm 要 -- 且会把它吞掉。
export function e2eCommand(testCommand: string | undefined, files: string[]): string {
  const pm = /^(pnpm|yarn)\s/.exec(testCommand?.trim() ?? '')?.[1];
  return pm ? `${pm} run e2e ${files.map(quote).join(' ')}` : `npm run e2e -- ${files.map(quote).join(' ')}`;
}
// 改动前后两次合用的时限：实测单个任务的测试 3–20 秒，全量要十分钟也证明不了这次改动。
// 带 e2e 时每遍要先构建前端、起浏览器，实测一个 spec 15 秒上下，留宽一些。
const PROVE_BUDGET_MS = 3 * 60 * 1000;
const PROVE_E2E_BUDGET_MS = 6 * 60 * 1000;
const FULL_TESTS_MS = 10 * 60 * 1000;
const RERUN_MS = 3 * 60 * 1000;
// 受影响测试一般几个到几十个文件；核心文件被引用得多时接近全量，留 5 分钟。
const AFFECTED_MS = 5 * 60 * 1000;
const PROVE_TAIL = 2000;
const TAIL = 8192;
// 全量的失败汇总（每条带堆栈）要整段留下来才认得出挂了哪些文件。
const FULL_TAIL_BYTES = 64 * 1024;
type Run = (command: string, timeoutMs: number, tailBytes?: number) => Promise<SandboxedTestResult>;
type Outcome = { status: Verification['status']; reason: string };
// 跑之前沙盒起不来也只是没跑成，记成 sandbox_error 交 Banz。
const runOnce = (run: Run, command: string, timeoutMs: number, tailBytes?: number): Promise<SandboxedTestResult> => (tailBytes ? run(command,timeoutMs,tailBytes) : run(command,timeoutMs)).catch(() => ({ result: 'sandbox_error' as const, exitCode: null, outputTail: '测试沙盒启动或配置失败' }));
const proveRun = (r: SandboxedTestResult): ProveRun => ({ result: r.result, tail: r.outputTail.slice(-PROVE_TAIL) });

// worktree 此时是干净的 HEAD：把 swap 里的路径换回基线跑一遍，再按路径换回 HEAD。换不回来就给出原因，调用方按失败记。
async function atBaseline(cwd: string, baseline: string, swap: { status: string; path: string }[], go: () => Promise<SandboxedTestResult>): Promise<{ result: SandboxedTestResult; broken: string | null }> {
  const head = git(cwd,['rev-parse','HEAD']);
  const existedBefore = swap.filter((c) => c.status !== 'A').map((c) => c.path);
  const addedSince = swap.filter((c) => c.status === 'A').map((c) => c.path);
  noteSwap(cwd,swap);
  if (existedBefore.length) git(cwd,['checkout',baseline,'--',...existedBefore]);
  for (const path of addedSince) rmSync(join(cwd,path),{ force: true });
  const result = await go();
  undoSwap(cwd);
  const dirty = git(cwd,['status','--porcelain','-z','--no-renames','--untracked-files=no','--ignore-submodules=all'],Number.MAX_SAFE_INTEGER,false);
  if (dirty) return { result, broken: `改回改动前跑完后没能恢复工作区：${readableStatus(dirty).replaceAll('\n','、')}` };
  if (git(cwd,['rev-parse','HEAD']) !== head) return { result, broken: '改回改动前跑测试时 HEAD 变了' };
  return { result, broken: null };
}

// 工人加或改的测试：改动后要过、把非测试文件改回基线后要不过，才算证明了这次改动。
async function proveTests(input: { cwd: string; baseline: string; testCommand: string | undefined; run: Run }, evidence: CompletionEvidence): Promise<Outcome> {
  const { cwd, baseline } = input;
  const all = changes(cwd,baseline);
  const files = all.filter((c) => c.status !== 'D' && (TEST_NAME.test(c.path) || /(^|\/)__tests__\//.test(c.path))).map((c) => c.path);
  if (!files.length) return { status: 'unknown', reason: '没证明：工人没有加或改测试' };
  const dir = e2eDir(cwd);
  const e2e = dir ? files.filter((f) => f.startsWith(`${dir}/`)) : [];
  const unit = files.filter((f) => !e2e.includes(f));
  if (e2e.length && !hasE2eScript(cwd)) return { status: 'unknown', reason: `没证明：${e2e.join('、')} 是 Playwright e2e，仓库测试命令收不到，package.json 也没有 e2e 脚本` };
  // 仓库认不出测试命令时，工人写的 unittest 文件直接交给 unittest 跑：运营仓库的测试放在 _工具/ 下，回放里两单都是这样。
  const testCommand = input.testCommand ?? (unit.length && unit.every((f) => f.endsWith('.py') && readFileSync(join(cwd,f),'utf8').includes('unittest')) ? `${platform.shell.python} -m unittest discover` : undefined);
  if (unit.length && !testCommand) return { status: 'unknown', reason: '没证明：仓库没有测试命令' };
  // 两组接成一条：改动后两组都要过，改回改动前有一组不过就算证明了，和一条命令里点多个文件一样。
  const command = [...(unit.length && testCommand ? [scopedTestCommand(testCommand,unit)] : []), ...(e2e.length ? [e2eCommand(input.testCommand,e2e)] : [])].join(' && ');
  const budget = e2e.length ? PROVE_E2E_BUDGET_MS : PROVE_BUDGET_MS;
  const prove: ProveEvidence = evidence.prove = { files, command };
  const t0 = Date.now();
  const atHead = await runOnce(input.run,command,budget);
  prove.head = proveRun(atHead); evidence.test_output_tail = atHead.outputTail;
  if (atHead.result === 'sandbox_error') { evidence.test_result = 'sandbox_error'; return { status: 'fail', reason: 'tests_prove: sandbox_error' }; }
  if (atHead.result === 'timeout') return { status: 'unknown', reason: '没判成：测试超时' };
  if (atHead.result === 'fail') return { status: 'fail', reason: '工人的测试在改动后没过' };
  const swap = all.filter((c) => !isTest(c.path));
  if (!swap.length) return { status: 'unknown', reason: '没证明：只改了测试，没有改动可证明' };
  const left = budget - (Date.now() - t0);
  if (left <= 0) return { status: 'unknown', reason: '没判成：测试超时' };
  const { result: atBase, broken } = await atBaseline(cwd,baseline,swap,() => runOnce(input.run,command,left));
  prove.base = proveRun(atBase);
  if (broken) return { status: 'fail', reason: broken };
  if (atBase.result === 'sandbox_error') { evidence.test_result = 'sandbox_error'; return { status: 'fail', reason: 'tests_prove: sandbox_error' }; }
  if (atBase.result === 'timeout') return { status: 'unknown', reason: '没判成：测试超时' };
  if (atBase.result === 'pass') return { status: 'unknown', reason: '没证明：这些测试在改动前也能过' };
  return { status: 'pass', reason: `改动前失败、改动后通过：${files.length} 个测试文件` };
}

// 从 vitest 的失败汇总里认出挂了的测试文件；数目和「Test Files N failed」对不上、或有不属于哪个文件的 Unhandled Error，就认不出。
export function failedTestFiles(cwd: string, output: string): string[] | null {
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\x1b\[[0-9;]*m/g,'');
  const count = /Test Files\s+(\d+) failed/.exec(text)?.[1];
  if (!count || /Unhandled (Error|Rejection)/i.test(text)) return null;
  const files = [...new Set([...text.matchAll(/^\s*FAIL\s+(\S+)/gm)].map((m) => m[1] ?? ''))].filter((f) => f && existsSync(join(cwd,f)));
  return files.length === Number(count) ? files : null;
}

// 单独复跑还挂的文件换回改动前再跑一遍：改动前就挂的不是这单弄坏的，不算它（修元自己时工人环境里本来就挂的测试把单子卡住过）。
// 这单新加的测试改动前没有，照样算。
async function beforeChange(input: { cwd: string; baseline: string; testCommand: string; run: Run }, files: string[]): Promise<{ evidence: BaseEvidence; ours: string[]; broken: string | null } | null> {
  const all = changes(input.cwd,input.baseline);
  const added = new Set(all.filter((c) => c.status === 'A').map((c) => c.path));
  const old = files.filter((f) => !added.has(f));
  if (!old.length) return null;
  const command = scopedTestCommand(input.testCommand,old);
  const { result, broken } = await atBaseline(input.cwd,input.baseline,all,() => runOnce(input.run,command,RERUN_MS,FULL_TAIL_BYTES));
  const failed = result.result === 'fail' ? failedTestFiles(input.cwd,result.outputTail) ?? (old.length === 1 ? old : []) : [];
  const preexisting = old.filter((f) => failed.includes(f));
  return { evidence: { files: old, command, result: result.result, preexisting }, ours: files.filter((f) => !preexisting.includes(f)), broken };
}
/** 改动前就挂、没算这单的测试文件，汇报里提一句。 */
export const preexistingTests = (evidence: CompletionEvidence | null | undefined): string[] => [...evidence?.rerun?.base?.preexisting ?? [], ...evidence?.affected?.rerun?.base?.preexisting ?? []];
type Say = { pass: (note: string) => string; fail: (note: string) => string };
const FULL_SAY: Say = { pass: (note) => `tests_pass: pass（${note}）`, fail: (note) => `tests_pass: fail（${note}）` };
const AFFECTED_SAY: Say = { pass: (note) => `受影响测试：${note}`, fail: (note) => `受影响测试没过：${note}` };
// 复跑还挂时的结论：改动前也挂的剔掉，剩下的才算这单没过。
async function judgeStillFailing(input: { cwd: string; baseline: string | null; testCommand: string; run: Run }, firstFailed: string[], output: string, rerun: RerunEvidence, say: Say): Promise<Outcome> {
  const files = failedTestFiles(input.cwd,output) ?? firstFailed;
  const before = input.baseline ? await beforeChange({ ...input, baseline: input.baseline },files) : null;
  if (!before) return { status: 'fail', reason: say.fail(`${files.join('、')} 单独复跑还挂`) };
  rerun.base = before.evidence;
  if (before.broken) return { status: 'fail', reason: before.broken };
  const pre = before.evidence.preexisting.join('、');
  if (!before.ours.length) return { status: 'pass', reason: say.pass(`${pre} 改动前就挂，不算这单`) };
  return { status: 'fail', reason: say.fail(`${before.ours.join('、')} 单独复跑还挂${pre ? `；${pre} 改动前就挂，不算这单` : ''}`) };
}

// 多单并跑、机器忙时，计时和超时类用例会随机挂：首跑挂了的文件单独复跑一次，复跑过了才算过；业务断言一条不放宽。
async function fullTests(input: { cwd: string; baseline: string | null; testCommand: string | undefined; run: Run }, evidence: CompletionEvidence): Promise<Outcome> {
  const head = git(input.cwd,['rev-parse','HEAD']);
  const result = input.testCommand ? await runOnce(input.run,input.testCommand,FULL_TESTS_MS,FULL_TAIL_BYTES) : { result: 'sandbox_error' as const, exitCode: null, outputTail: 'workers.yaml 缺少 repo_test_commands 测试命令' };
  evidence.test_result = result.result; evidence.test_output_tail = result.outputTail.slice(-TAIL);
  const moved = () => head !== git(input.cwd,['rev-parse','HEAD']);
  if (moved()) return { status: 'fail', reason: `tests_pass: ${result.result}；测试前后 HEAD 改变` };
  if (result.result === 'timeout') return { status: 'unknown', reason: '没判成：全量测试超时' };
  const files = result.result === 'fail' && input.testCommand ? failedTestFiles(input.cwd,result.outputTail) : null;
  if (!files || !input.testCommand) return { status: result.result === 'pass' ? 'pass' : 'fail', reason: `tests_pass: ${result.result}` };
  const command = scopedTestCommand(input.testCommand,files);
  const again = await runOnce(input.run,command,RERUN_MS,FULL_TAIL_BYTES);
  const rerun: RerunEvidence = evidence.rerun = { files, command, result: again.result }; evidence.test_result = again.result; evidence.test_output_tail = again.outputTail.slice(-TAIL);
  if (moved()) return { status: 'fail', reason: `tests_pass: ${again.result}；测试前后 HEAD 改变` };
  if (again.result === 'timeout') return { status: 'unknown', reason: `没判成：首跑挂了 ${files.length} 个文件，单独复跑超时` };
  if (again.result === 'pass') return { status: 'pass', reason: `tests_pass: pass（首跑挂了 ${files.join('、')}，单独复跑都过了，按机器忙时的偶发失败算）` };
  if (again.result !== 'fail') return { status: 'fail', reason: `tests_pass: ${again.result}（首跑挂了 ${files.length} 个文件，单独复跑还挂）` };
  return judgeStillFailing({ ...input, testCommand: input.testCommand },files,again.outputTail,rerun,FULL_SAY);
}

// L1 起：引用了改动源文件的测试都要过，挂了的文件单独复跑一次（同全量）。一个都没引用到说明这些改动没有单测管着，按高一级补跑全量。
async function affectedTests(input: { cwd: string; baseline: string | null; testCommand: string | undefined; run: Run }, lv: VerifyLevel, evidence: CompletionEvidence): Promise<Outcome | null> {
  if (!lv.affected || !lv.sources.length) return null;
  const command = `${lv.affected} ${lv.sources.map(quote).join(' ')}`;
  const first = await runOnce(input.run,command,AFFECTED_MS,FULL_TAIL_BYTES);
  const affected: AffectedEvidence = evidence.affected = { sources: lv.sources, command, result: first.result, tail: first.outputTail.slice(-PROVE_TAIL) };
  if (first.result === 'sandbox_error') return { status: 'fail', reason: '受影响测试：sandbox_error' };
  if (first.result === 'timeout') return { status: 'unknown', reason: '没判成：受影响测试超时' };
  // eslint-disable-next-line no-control-regex
  const text = first.outputTail.replace(/\x1b\[[0-9;]*m/g,'');
  if (first.result === 'pass') {
    if (/No test files found/i.test(text)) { raiseLevel(lv,2,`${lv.sources.length} 个改动的源文件没有一个测试引用到（vitest related 找不到），没有单测管着，按高一级补跑全量`); return { status: 'pass', reason: '受影响测试：没有测试引用这些改动，改跑全量' }; }
    const n = /Test Files\s+(\d+) passed/.exec(text)?.[1];
    return { status: 'pass', reason: `受影响测试都过${n ? `（${n} 个文件）` : ''}` };
  }
  const files = failedTestFiles(input.cwd,first.outputTail);
  if (!files || !input.testCommand) return { status: 'fail', reason: '受影响测试没过' };
  const rerun = scopedTestCommand(input.testCommand,files);
  const again = await runOnce(input.run,rerun,RERUN_MS,FULL_TAIL_BYTES);
  const evidenceRerun: RerunEvidence = affected.rerun = { files, command: rerun, result: again.result };
  if (again.result === 'timeout') return { status: 'unknown', reason: `没判成：受影响测试首跑挂了 ${files.length} 个文件，单独复跑超时` };
  if (again.result === 'pass') return { status: 'pass', reason: `受影响测试首跑挂了 ${files.join('、')}，单独复跑都过了，按机器忙时的偶发失败算` };
  if (again.result !== 'fail') return { status: 'fail', reason: `受影响测试没过：${files.join('、')} 单独复跑还挂` };
  return judgeStillFailing({ ...input, testCommand: input.testCommand },files,again.outputTail,evidenceRerun,AFFECTED_SAY);
}

// 规则表读不出不能当没有：按只认文档的内置表判（代码都按没覆盖算 L2），理由里写明。
function levelOf(cwd: string, baseline: string, floors: Floor[], failed: (error: unknown) => void): VerifyLevel | undefined {
  try { return verifyLevel(cwd,baseline,floors); }
  catch (error) {
    try { return { ...classify(levelChanges(cwd,baseline),null,[...floors,{ level: 2, why: `规则表 verify-levels.yaml 读不出（${gitReason(error)}），按 L2` }]), sources: [], e2e: [] }; }
    catch (again) { failed(again); return undefined; }
  }
}

export async function verifyCompletion(input: { criteria: CompletionCriterion[]; cwd: string | null; baseline: string | null; branch: string | null; ignore: string[]; testCommand: string | undefined; run: Run; signal: AbortSignal; floors?: Floor[]; failed?: (error: unknown) => void }): Promise<CompletionEvidence> {
  const evidence: CompletionEvidence = { criteria: input.criteria, verification: [], test_output_tail: '', test_files_changed: [], git_status: '' };
  let blocked = false;
  const { cwd, baseline, branch } = input;
  const lv = cwd && baseline ? levelOf(cwd,baseline,input.floors ?? [],input.failed ?? (() => {})) : undefined;
  if (lv) evidence.level = lv;
  if (cwd && baseline) { try { evidence.test_files_changed = testFiles(cwd,baseline); } catch { /* 核实项另记失败。 */ } }
  const docs = !!lv && lv.files.length > 0 && lv.files.every((f) => f.level === 0);
  const wanted = new Set(input.criteria);
  for (const criterion of COMPLETION_CRITERIA) {
    // 中改动和高风险补跑全量；仓库没配测试命令就跑不了，理由里写明，不拦。
    if (criterion === 'tests_pass' && lv?.full && !wanted.has('tests_pass')) {
      if (input.testCommand) wanted.add('tests_pass'); else lv.reasons.push(`L${lv.level} 要跑全量单测，但仓库没配测试命令，没跑`);
    }
    if (!wanted.has(criterion)) continue;
    if (blocked || input.signal.aborted) { evidence.verification.push({ criterion, status: 'skipped', reason: input.signal.aborted ? '核实已中止' : '前项未通过' }); continue; }
    let outcome: Outcome;
    try {
      if (!cwd || !baseline || !branch) throw new Error('无可验证 worktree/本票分支');
      if (criterion === 'new_commit') {
        const pass = git(cwd,['symbolic-ref','--quiet','HEAD']) === `refs/heads/${branch}` && Number(git(cwd,['rev-list','--count',`${baseline}..HEAD`])) > 0;
        outcome = { status: pass ? 'pass' : 'fail', reason: pass ? '本票分支有新提交' : '本票分支没有新提交或 HEAD 不在本票分支' };
      } else if (criterion === 'clean_tree') {
        // 保留 -z 的原始路径，包括文件名内的空格、换行和非 ASCII 字符。
        const status = git(cwd,['status','--porcelain','-z','--no-renames','--untracked-files=all','--ignore-submodules=all'],Number.MAX_SAFE_INTEGER,false);
        evidence.git_status = readableStatus(status);
        const entries = status.split('\0').filter(Boolean).map((row) => row.slice(3));
        const pass = entries.every((path) => ignored(path,input.ignore));
        outcome = { status: pass ? 'pass' : 'fail', reason: pass ? '工作区干净（扣除忽略项）' : '工作区仍有未忽略的改动或新文件' };
      } else if (docs && !(criterion === 'tests_pass' && lv.full)) outcome = { status: 'pass', reason: `只改了文档，不用测试：${lv.files.map((f) => f.path).join('、')}` };
      else if (criterion === 'tests_prove') {
        outcome = await proveTests({ cwd, baseline, testCommand: input.testCommand, run: input.run }, evidence);
        // 要跑全量时受影响测试是它的子集，不重复跑。
        const affected = outcome.status === 'pass' && lv && !lv.full ? await affectedTests({ cwd, baseline, testCommand: input.testCommand, run: input.run }, lv, evidence) : null;
        if (affected) outcome = affected.status === 'pass' ? { status: 'pass', reason: `${outcome.reason}；${affected.reason}` } : affected;
      }
      else outcome = await fullTests({ cwd, baseline, testCommand: input.testCommand, run: input.run }, evidence);
    } catch (error) {
      const why = !cwd || !baseline || !branch ? '无可验证 worktree/本票分支' : `git 出错：${gitReason(error)}`;
      outcome = { status: 'fail', reason: `${evidence.test_result ? `${criterion}: ${evidence.test_result}；` : ''}${why}` };
    }
    evidence.verification.push({ criterion, ...outcome }); blocked = outcome.status === 'fail';
  }
  evidence.criteria = COMPLETION_CRITERIA.filter((c) => wanted.has(c));
  // 即使前项失败，仍把 status 放进持久化证据，供补跑 prompt 使用。
  if (cwd && !evidence.git_status) { try { evidence.git_status = readableStatus(git(cwd,['status','--porcelain','-z','--no-renames','--untracked-files=all','--ignore-submodules=all'],Number.MAX_SAFE_INTEGER,false)); } catch { evidence.git_status = 'git status 读取失败'; } }
  if (cwd && baseline) { try { evidence.test_files_changed = testFiles(cwd,baseline); } catch { /* 已有失败事实。 */ } }
  return evidence;
}

// 这一级在完成标准之外要跑的命令：typecheck、lint、界面改动的 e2e 冒烟（带 trace 截屏，落在票的临时目录）；派工的 acceptance 已有同一条命令就不重复。
// 补跑的全量也要进验收，verdict 才算它。
export function levelChecks(evidence: CompletionEvidence, given: AcceptanceCheck[], cwd: string, testCommand: string | undefined): AcceptanceCheck[] {
  const lv = evidence.level;
  if (!lv || lv.level === 0) return given;
  const named = new Set(given.flatMap((c) => c.kind === 'criterion' ? [c.name] : []));
  const have = new Set(given.flatMap((c) => c.kind === 'command' ? [c.cmd.trim()] : []));
  const e2e = lv.e2e.length && hasE2eScript(cwd) ? [`${e2eCommand(testCommand,[]).trimEnd()} --trace on --output "$TMPDIR/yuan-e2e" ${lv.e2e.map(quote).join(' ')}`] : [];
  if (lv.e2e.length && !e2e.length) lv.reasons.push(`L3 要跑 e2e 冒烟（${lv.e2e.join('、')}），但仓库 package.json 没有 e2e 脚本，没跑`);
  const extra: AcceptanceCheck[] = [
    ...evidence.criteria.includes('tests_pass') && !named.has('tests_pass') ? [{ kind: 'criterion' as const, name: 'tests_pass' as const }] : [],
    ...[lv.typecheck, lv.lint, ...e2e].filter((cmd): cmd is string => !!cmd && !have.has(cmd)).map((cmd) => ({ kind: 'command' as const, cmd })),
  ];
  return [...given, ...extra];
}
