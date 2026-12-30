// 全量挂了什么时候单独复跑。
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { CompletionCriterion } from '@yuan/shared';
import { git } from '../../src/workers/worktree.ts';
import { failedTestFiles, verifyCompletion } from '../../src/workers/completion.ts';
import { forAll, type Draw } from './kit.ts';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const put = (cwd: string, files: Record<string, string>) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, name)), { recursive: true }); writeFileSync(join(cwd, name), text); } };
const commit = (cwd: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'c']); };
const FILES = ['a.test.js', 'b.test.js', 'test/c.test.js'];
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'yuan-prop-co-')); dirs.push(cwd);
  git(cwd, ['init', '-q', '-b', 'main']);
  put(cwd, { 'mod.js': 'old\n', 'verify-levels.yaml': 'small_files: 99\nsmall_lines: 999\ncommands:\n  affected: run-affected\nrules:\n  - { level: 1, why: code, paths: ["**"] }\n' }); commit(cwd);
  const baseline = git(cwd, ['rev-parse', 'HEAD']);
  git(cwd, ['checkout', '-q', '-b', 'yuan/t']);
  put(cwd, { 'mod.js': 'new\n', ...Object.fromEntries(FILES.map((f) => [f, 't\n'])) }); commit(cwd);
  return { cwd, baseline };
}
type Result = 'pass' | 'fail' | 'timeout' | 'sandbox_error';
async function judge(r: { cwd: string; baseline: string }, criteria: CompletionCriterion[], run: (command: string) => { result: Result; outputTail: string }, testCommand = 'npx vitest run') {
  return verifyCompletion({ criteria, cwd: r.cwd, baseline: r.baseline, branch: 'yuan/t', ignore: [], testCommand, signal: new AbortController().signal,
    run: async (command) => ({ exitCode: null, ...run(command) }) });
}

it('只有认出的失败文件数对得上且没有 Unhandled 才复跑，新测试复跑还挂一定没过', async () => {
  const r = repo(); const seen = { rerun: 0, refused: 0 };
  const gen = (d: Draw) => ({
    failed: d.list(() => d.pick([...FILES, 'ghost.test.js']), 1, 4), off: d.pick([0, 0, 0, 0, 0, 1, 2]),
    unhandled: d.pick(['', '', '', '', 'Unhandled Errors', 'Unhandled Rejection']), ansi: d.bool(), summary: d.pick([true, true, true, true, true, false]), again: d.pick(['pass', 'fail'] as const),
  });
  await forAll(gen, async (c) => {
    const paint = (s: string) => c.ansi ? `\x1b[31m${s}\x1b[39m` : s;
    const distinct = new Set(c.failed.filter((f) => existsSync(join(r.cwd, f))));
    const count = new Set(c.failed).size + c.off;
    const output = `${c.failed.map((f) => ` ${paint('FAIL')}  ${f} > 某个用例`).join('\n')}\n${c.summary ? `${paint(' Test Files ')} ${paint(`${count} failed`)} | 1 passed\n` : ''}${c.unhandled}`;
    const recognised = c.summary && count > 0 && !c.unhandled && distinct.size === count;
    const files = failedTestFiles(r.cwd, output);
    expect(files === null ? null : [...files].sort()).toEqual(recognised ? [...distinct].sort() : null);
    const calls: string[] = [];
    const evidence = await judge(r, ['tests_pass'], (command) => { calls.push(command); return calls.length === 1 ? { result: 'fail', outputTail: output } : { result: c.again, outputTail: output }; });
    expect(calls.length).toBe(recognised ? 2 : 1);
    expect(evidence.verification[0]?.status).toBe(recognised && c.again === 'pass' ? 'pass' : 'fail');
    if (recognised) seen.rerun++; else seen.refused++;
  }, { runs: 28, seed: 5 });
  expect(seen.rerun).toBeGreaterThan(5);
  expect(seen.refused).toBeGreaterThan(8);
});
