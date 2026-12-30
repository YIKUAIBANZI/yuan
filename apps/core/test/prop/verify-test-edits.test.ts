// 只差改旧测试时请元判的那一步。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { git } from '../../src/workers/worktree.ts';
import { verify, type AcceptanceCheck } from '../../src/verify/index.ts';
import { readTestEditsJudgement } from '../../src/verify/test-edits.ts';
import type { CompletionEvidence } from '../../src/workers/completion.ts';
import { everyOne, product } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const commit = (cwd: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c']); };
function repo(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prop-te-')); dirs.push(cwd);
  git(cwd, ['init', '-q']);
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); }
  commit(cwd);
  return { cwd, baseline: git(cwd, ['rev-parse', 'HEAD']) };
}

it('只差改旧测试一条时才请元判，判对得上才通过并写明文件，否则仍存疑', async () => {
  const edited = repo({ 'test/a.test.ts': 'old\n' }); writeFileSync(join(edited.cwd, 'test/a.test.ts'), 'new\n'); commit(edited.cwd);
  const clean = repo({ 'test/a.test.ts': 'old\n' }); writeFileSync(join(clean.cwd, 'test/a.test.ts'), 'old\nmore\n'); commit(clean.cwd);
  const states = ['pass', 'fail', 'skipped', 'unknown'] as const;
  const judges = ['fits', 'unfit', 'timeout', 'malformed', 'none'] as const;
  const cases = [...product(states, states, [true, false], [true, false], judges)].filter(([a, b]) => states.indexOf(a) <= states.indexOf(b));
  const results: { key: (typeof cases)[number]; called: number; verdict: string; tamper: string[]; named: string[] | undefined }[] = [];
  for (const key of cases) {
    const [a, b, touched, allow, judge] = key; const r = touched ? edited : clean; let called = 0;
    const evidence: CompletionEvidence = { criteria: ['new_commit', 'clean_tree'], verification: [{ criterion: 'new_commit', status: a, reason: 'a' }, { criterion: 'clean_tree', status: b, reason: 'b' }], test_output_tail: '', test_files_changed: [], git_status: '' };
    const checks: AcceptanceCheck[] = [{ kind: 'criterion', name: 'new_commit' }, { kind: 'criterion', name: 'clean_tree' }];
    const report = await verify({ checks, evidence, cwd: r.cwd, baseline: r.baseline, allowTestEdits: allow, run: async () => ({ exit: 0, tail: '', timedOut: false }),
      ...(judge !== 'none' && { judgeTestEdits: async () => {
        called++;
        if (judge === 'timeout') throw new Error('timeout');
        return readTestEditsJudgement(judge === 'malformed' ? { fits: 'yes' } : { fits: judge === 'fits', reason: 'r' });
      } }) });
    results.push({ key, called, verdict: report.verdict, tamper: report.tamper, named: report.test_edits?.files });
  }
  let asked = 0;
  const n = everyOne(results, ({ key: [a, b, touched, allow, judge], called, verdict, tamper, named }) => {
    const failed = a === 'fail' || b === 'fail';
    const allPass = a === 'pass' && b === 'pass';
    const suspect = touched && !allow && !failed;
    const judged = suspect && allPass && judge !== 'none';
    expect(called).toBe(judged ? 1 : 0);
    if (judged) asked++;
    const cleared = judged && judge === 'fits';
    expect(tamper).toEqual(suspect && !cleared ? ['test/a.test.ts'] : []);
    expect(named).toEqual(judged && (judge === 'fits' || judge === 'unfit') ? ['test/a.test.ts'] : undefined);
    expect(verdict).toBe(failed ? 'fail' : allPass && (!suspect || cleared) ? 'pass' : 'unknown');
  });
  expect(n).toBe(200);
  expect(asked).toBe(4);
});
