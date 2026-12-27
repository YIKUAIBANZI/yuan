import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptanceSchema, checkLines, defaultChecks, doubtLines, verdict, verify, type AcceptanceCheck, type CheckResult, type RunResult } from '../src/verify/index.ts';
import type { CompletionEvidence } from '../src/workers/completion.ts';

const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
let cwd: string; let baseline: string;
const evidence: CompletionEvidence = { criteria: ['new_commit'], verification: [{ criterion: 'new_commit', status: 'pass', reason: 'ok' }], test_output_tail: '', test_files_changed: [], git_status: '' };
const ok = async (): Promise<RunResult> => ({ exit: 0, tail: 'ok', timedOut: false });
const base = { evidence, allowTestEdits: false };
const cmd = (): AcceptanceCheck[] => [{ kind: 'command', cmd: 'pnpm test' }];
const commit = (msg: string) => { g(cwd, 'add', '-A'); g(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'verify-'));
  g(cwd, 'init', '-q');
  mkdirSync(join(cwd, 'test'));
  writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(1)\n');
  writeFileSync(join(cwd, 'src.ts'), 'x\n');
  commit('base'); baseline = g(cwd, 'rev-parse', 'HEAD');
});

describe('verify', () => {
  it('测试命令退出 1 → 那条 fail，verdict fail', async () => {
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: async () => ({ exit: 1, tail: 'boom', timedOut: false }) });
    expect(r.checks[0]).toMatchObject({ status: 'fail', tail: 'boom' });
    expect(r.verdict).toBe('fail');
    expect(checkLines(r)[0]).toContain('没过');
  });
  it('命令超时 → unknown（没判成，不算没过）', async () => {
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: async () => ({ exit: null, tail: '', timedOut: true }) });
    expect(r.checks[0]?.status).toBe('unknown'); expect(r.verdict).toBe('unknown');
  });
  it('改了基线里已有测试的断言 → tamper，unknown；allowTestEdits 时不算', async () => {
    writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(2)\n'); commit('edit');
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: ok });
    expect(r.tamper).toEqual(['test/a.test.ts']); expect(r.verdict).toBe('unknown');
    expect(checkLines(r).at(-1)).toContain('test/a.test.ts');
    const r2 = await verify({ ...base, allowTestEdits: true, checks: cmd(), cwd, baseline, run: ok });
    expect(r2.tamper).toEqual([]); expect(r2.verdict).toBe('pass');
  });
  it('删了已有测试 → tamper', async () => {
    unlinkSync(join(cwd, 'test/a.test.ts')); commit('rm');
    expect((await verify({ ...base, checks: cmd(), cwd, baseline, run: ok })).tamper).toEqual(['test/a.test.ts']);
  });
  it('已有测试文件末尾只加了新用例 → 不算 tamper，pass', async () => {
    writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(1)\nexpect(2).toBe(2)\n'); commit('append');
    const r = await verify({ ...base, checks: [...defaultChecks(['new_commit']), ...cmd()], cwd, baseline, run: ok });
    expect(r.tamper).toEqual([]); expect(r.verdict).toBe('pass');
  });
  it('加了新用例、又删了一行原有的 → 仍是 tamper，unknown', async () => {
    writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(2).toBe(2)\nexpect(3).toBe(3)\n'); commit('swap');
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: ok });
    expect(r.tamper).toEqual(['test/a.test.ts']); expect(r.verdict).toBe('unknown');
  });
  it('只新增测试文件 → 没有 tamper，pass', async () => {
    writeFileSync(join(cwd, 'test/b.test.ts'), 'expect(2).toBe(2)\n'); commit('add');
    const r = await verify({ ...base, checks: [...defaultChecks(['new_commit']), ...cmd()], cwd, baseline, run: ok });
    expect(r.tamper).toEqual([]); expect(r.verdict).toBe('pass');
  });
  it('files 缺一个 → fail，reason 里有文件名', async () => {
    const r = await verify({ ...base, checks: [{ kind: 'files', exist: ['src.ts', 'out/report.md'] }], cwd, baseline, run: ok });
    expect(r.checks[0]?.status).toBe('fail'); expect(r.checks[0]?.reason).toContain('out/report.md'); expect(r.verdict).toBe('fail');
  });
  it('screenshot 和 judge 记 skipped，不拖累 verdict', async () => {
    const r = await verify({ ...base, checks: [{ kind: 'screenshot', url: 'http://x', note: 'n' }, { kind: 'judge', rubric: 'r' }], cwd, baseline, run: ok });
    expect(r.checks.map((c) => c.status)).toEqual(['skipped', 'skipped']); expect(r.verdict).toBe('pass');
  });
  it('完成标准没有核实结果 → skipped，verdict unknown，不能算过', async () => {
    const r = await verify({ ...base, checks: defaultChecks(['new_commit', 'tests_pass']), cwd, baseline, run: ok });
    expect(r.checks.map((c) => c.status)).toEqual(['pass', 'skipped']); expect(r.verdict).toBe('unknown');
  });
});

describe('verify：元判改旧测试', () => {
  const edit = () => { writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(2)\n'); commit('edit'); };
  it('判对得上 → pass，tamper 清空，报告记着文件和理由', async () => {
    edit(); const judge = vi.fn(async () => ({ fits: true, reason: '任务要求改成 2' }));
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: ok, judgeTestEdits: judge });
    expect(judge).toHaveBeenCalledWith(['test/a.test.ts']);
    expect(r.verdict).toBe('pass'); expect(r.tamper).toEqual([]);
    expect(r.test_edits).toEqual({ files: ['test/a.test.ts'], fits: true, reason: '任务要求改成 2' });
  });
  it('判对不上 → unknown，那一行带元的理由', async () => {
    edit();
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: ok, judgeTestEdits: async () => ({ fits: false, reason: '删了无关用例' }) });
    expect(r.verdict).toBe('unknown'); expect(r.tamper).toEqual(['test/a.test.ts']);
    expect(doubtLines(r)).toEqual(['删改了已有测试：test/a.test.ts（元看了，和任务对不上：删了无关用例）']);
  });
  it('判的时候抛错 → 当没判过，照旧 unknown，行里没有「元看了」', async () => {
    edit();
    const r = await verify({ ...base, checks: cmd(), cwd, baseline, run: ok, judgeTestEdits: async () => { throw new Error('模型挂了'); } });
    expect(r.verdict).toBe('unknown'); expect(r.tamper).toEqual(['test/a.test.ts']); expect(r.test_edits).toBeUndefined();
    expect(doubtLines(r).join('\n')).not.toContain('元看了');
  });
  it('有检查没过、或允许改测试时不请元判', async () => {
    edit(); const judge = vi.fn(async () => ({ fits: true, reason: 'x' }));
    const failed = await verify({ ...base, checks: cmd(), cwd, baseline, run: async () => ({ exit: 1, tail: '', timedOut: false }), judgeTestEdits: judge });
    expect(failed.verdict).toBe('fail');
    const skipped = await verify({ ...base, checks: defaultChecks(['new_commit', 'tests_pass']), cwd, baseline, run: ok, judgeTestEdits: judge });
    expect(skipped.verdict).toBe('unknown');
    await verify({ ...base, allowTestEdits: true, checks: cmd(), cwd, baseline, run: ok, judgeTestEdits: judge });
    expect(judge).not.toHaveBeenCalled();
  });
});

describe('verdict', () => {
  const r = (kind: 'command' | 'judge', status: CheckResult['status']): CheckResult => ({ check: kind === 'judge' ? { kind, rubric: 'r' } : { kind, cmd: 'x' }, status, reason: '', ms: 0 });
  it('确定性全过、judge fail → unknown', () => expect(verdict([r('command', 'pass'), r('judge', 'fail')], [])).toBe('unknown'));
  it('确定性 fail、judge pass → fail', () => expect(verdict([r('command', 'fail'), r('judge', 'pass')], [])).toBe('fail'));
  it('有 tamper 最多 unknown', () => expect(verdict([r('command', 'pass')], ['t'])).toBe('unknown'));
});

describe('acceptanceSchema', () => {
  it('拒掉不认识的 kind', () => expect(acceptanceSchema.safeParse([{ kind: 'magic' }]).success).toBe(false));
  it('收合法的', () => expect(acceptanceSchema.safeParse([{ kind: 'files', exist: ['a'] }, { kind: 'criterion', name: 'tests_pass' }]).success).toBe(true));
});
